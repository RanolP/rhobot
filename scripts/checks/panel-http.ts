// Checks: the panel in front of a real orchestrator, over HTTP. One page, route or stream alone: panel-*.ts, with check-panel.ts.
// Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { Orchestrator } from "../../src/orchestrator/orchestrator.ts";
import type { Event } from "../../src/orchestrator/event.ts";
import type { ThreadHandler } from "../../src/threads/thread-handler.ts";
import { ScriptedRouter } from "../../src/router/scripted.ts";
import { Scheduler } from "../../src/scheduler/scheduler.ts";
import { type SettingsPage, startPanel, statusPage, type StatusPage } from "../../src/panel/panel.ts";
import type { Item } from "../../src/panel/log-types.ts";
import { validateA2ui } from "../../src/threads/a2ui.ts";
import { ThreadRegistry } from "../../src/orchestrator/threads.ts";
import { finish, logs, tmp, until } from "../check-light.ts";
import { get, post } from "../check-panel.ts";

let passed = false;
try {
  // bs. Regression caught: a panel request without the cookie is served (or a GET mutates), an inbox send reaches the wrong thread, leaves the event in the inbox, or is lost on restart; a drop leaves the event in the inbox or goes unjournaled; the status JSON omits a schedule.
  {
    const dir = join(tmp, "panel");
    const hang = { on: true };
    const seenP: Event[] = [];
    const handlerP: ThreadHandler = { name: "threads", async receive(event) { seenP.push(event); if (hang.on) await new Promise(() => {}); } };
    const mkP = () => new Orchestrator({ router: new ScriptedRouter(() => "Unspecified"), interfaces: () => [], threadHandler: handlerP, unspecifiedFile: join(dir, "u.jsonl"), dataDir: dir, log: (m) => logs.push(m) });
    const schedP = new Scheduler({ file: join(dir, "schedules.jsonl"), now: () => Date.parse("2026-12-01T00:00:00+09:00"), fire: () => {}, log: (m) => logs.push(m) });
    const uiCalls: { threadId: string; action: unknown }[] = [];
    const depsOf = (o: Orchestrator) => ({
      inbox: () => o.inbox(),
      threads: () => o.threads.list().map((t) => ({ id: t.id, origin: t.origin })),
      schedules: () => schedP.listAll(),
      requests: () => [],
      answer: () => false,
      close: () => false,
      journal: (n: number) => o.journalTail(n),
      mcp: () => [{ name: "demo", state: "failed" as const, lastError: "boom" }],
      mcpLogin: { state: () => ({ state: "idle" as const }), start: () => undefined },
      sources: () => [],
      jira: async () => ({ state: "not-logged-in" as const }),
      jiraLogin: { state: () => ({ state: "idle" as const }), start: () => {}, choose: () => {} },
      conversation: (id: string) => o.threadLog(id),
      uiAction: (threadId: string, action: unknown) => {
        uiCalls.push({ threadId, action });
        return o.threads.has(threadId); // not submitted: the hanging handler would replay it on restart
      },
      endedThreads: () => o.endedThreads(20),
      closeThread: (id: string) => o.closeThread(id),
      toolCalls: async () => new Map([[parked[0]?.id ?? "", [{ name: "jira_read", input: { key: "P-1" } }]]]),
      composing: () => false,
      busy: () => new Set<string>(),
      chatSend: async (to: { threadId: string } | { newThread: true }, text: string, _agent?: string, _todo?: string, sent?: string) => {
        if (sent !== undefined) await new Promise((r) => setTimeout(r, 30)); // choosing the thread takes a while
        const id = "threadId" in to && o.threads.has(to.threadId) ? to.threadId : o.threads.open({ interface: "WebChat" }).id;
        o.submit("WebChat", { ...(sent === undefined ? {} : { id: `web:${sent}` }), type: "webchat.message", threadId: id, payload: { text } });
        return id;
      },
      chatSent: (id: string) => o.known(`web:${id}`)?.threadId,
    });

    const p1 = mkP();
    p1.start();
    const target = p1.threads.open({ interface: "Console" });
    const parked = ["a", "b", "c", "d"].map((x) => p1.submit("check", { type: "mystery", payload: x }));
    await p1.idle();
    assert.equal(p1.inbox().length, 4);
    const panel1 = await startPanel({ port: 0, token: "tok", webBuild: () => "web", deps: depsOf(p1), log: (m) => logs.push(m) });
    assert.equal((await get(panel1, "/", false)).status, 401);
    assert.equal((await get(panel1, "/api/state", false)).status, 401);
    assert.equal((await post(panel1, "/api/threads/close", { id: target.id }, false)).status, 401);
    assert.equal((await get(panel1, "/api/threads/close")).status, 404); // no GET mutation
    assert.ok(p1.threads.has(target.id));
    assert.equal((await get(panel1, "/?token=wrong", false)).status, 401);
    const login = await get(panel1, "/?token=tok", false);
    assert.equal(login.status, 302);
    assert.match(login.headers.get("set-cookie") ?? "", /rhobot_panel=tok; HttpOnly; SameSite=Strict/);
    assert.equal((await get(panel1, "/")).status, 200);
    // A one-time login code signs a browser in once; reused or made up, it is refused.
    {
      const code = panel1.loginCode();
      const first = await get(panel1, `/?login=${code}`, false);
      assert.equal(first.status, 200);
      assert.match(first.headers.get("set-cookie") ?? "", /rhobot_panel=tok;.*SameSite=Strict/);
      assert.equal((await get(panel1, `/?login=${code}`, false)).status, 401);
      assert.equal((await get(panel1, "/?login=made-up", false)).status, 401);
    }
    {
      // The Status and Journal pages do not wait on the connections (keychain reads, a Jira lookup) only Settings shows.
      const slow = await startPanel({ port: 0, token: "tok", deps: { ...depsOf(p1), jira: () => new Promise<never>(() => {}) }, log: () => {} });
      for (const page of ["status", "journal"]) {
        // Its timer holds no process open, as one of setTimeout's would after the answer came.
        const late = AbortSignal.timeout(1_000);
        const res = await Promise.race([get(slow, `/api/page/${page}`), new Promise<undefined>((r) => late.addEventListener("abort", () => r(undefined)))]);
        assert.equal(res?.status, 200, `/api/page/${page} waited on the Jira status`);
      }
      await slow.close();
    }
    // send to the chosen thread; the handler hangs, which stands for a crash during the turn
    await p1.sendParked(parked[0]?.id ?? "", { threadId: target.id });
    await until(() => seenP.length === 1, "the sent event to reach the thread");
    assert.equal(seenP[0]?.id, parked[0]?.id);
    assert.equal(seenP[0]?.threadId, target.id);
    assert.deepEqual(p1.inbox().map((p) => p.event.id), parked.slice(1).map((e) => e.id));
    // A2UI: validation, a recorded surface in the thread page and across a registry rebuild, and the action route
    assert.throws(() => validateA2ui({ version: "1.0" }), /exactly one/);
    assert.throws(() => validateA2ui({ version: "2", createSurface: {} }), /version/);
    assert.throws(() => validateA2ui({ version: "1.0", createSurface: { surfaceId: 5 } }), /createSurface/);
    assert.throws(() => validateA2ui({ version: "1.0", callRendererFunction: {} }), /not supported/);
    validateA2ui({ version: "1.0", createSurface: { surfaceId: "s1", catalogId: "https://a2ui.org/specification/v1_0/basic_catalog.json" } });
    p1.threads.recordUi(target.id, { version: "1.0", createSurface: { surfaceId: "s1", catalogId: "https://a2ui.org/specification/v1_0/basic_catalog.json" } });
    p1.threads.recordUi(target.id, { version: "1.0", updateComponents: { surfaceId: "s1", components: [{ id: "root", component: "Text", text: "hello surface" }] } });
    const threadPage = ((await (await get(panel1, `/api/threads/${target.id}/view`)).json()) as { log: Item[] }).log;
    assert.ok(threadPage.some((x) => x.kind === "surface" && x.surface === "s1" && JSON.stringify(x.components).includes("hello surface")));
    // The view carries the stream's stamp, so a thread switch (which reconnects the stream and gets the stamp pushed at
    // once) does not read the same view twice.
    const viewStamp = ((await (await get(panel1, `/api/threads/${target.id}/view`)).json()) as { stamp?: string }).stamp;
    assert.equal(typeof viewStamp, "string");
    const streamRes = await get(panel1, `/api/stream?thread=${target.id}`);
    const reader = streamRes.stream();
    let sse = "";
    while (!/event: thread\ndata: [^\n]*\n/.test(sse)) sse += new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    assert.equal((JSON.parse(/event: thread\ndata: ([^\n]*)\n/.exec(sse)?.[1] ?? "{}") as { stamp?: string }).stamp, viewStamp);
    const rebuilt = new ThreadRegistry(join(dir, "threads"), () => {});
    assert.equal(rebuilt.ui(target.id).length, 2);
    const uiBody = { surfaceId: "s1", action: { name: "go", context: {} }, dataModel: { x: 1 } };
    assert.equal((await post(panel1, "/api/ui/action", { threadId: target.id, ...uiBody })).status, 200);
    assert.equal(uiCalls.length, 1);
    assert.equal(uiCalls[0]?.threadId, target.id);
    assert.deepEqual(uiCalls[0]?.action, uiBody);
    assert.equal((await post(panel1, "/api/ui/action", { threadId: "nope", ...uiBody })).status, 409);
    assert.equal((await post(panel1, "/api/ui/action", { threadId: target.id, ...uiBody }, false)).status, 401);
    await panel1.close();

    // restart: the unfinished event is replayed to the same thread and stays out of the inbox
    hang.on = false;
    seenP.length = 0;
    const p2 = mkP();
    p2.start();
    await p2.idle();
    assert.deepEqual(seenP.map((e) => [e.id, e.threadId]), [[parked[0]?.id, target.id]]);
    assert.deepEqual(p2.inbox().map((p) => p.event.id), parked.slice(1).map((e) => e.id));

    // send to a new thread, drop, and the status JSON
    schedP.add("thr", { in: "10m", text: "panel schedule" });
    const panel2 = await startPanel({ port: 0, token: "tok", deps: depsOf(p2), log: (m) => logs.push(m) });
    const newSent = { threadId: await p2.sendParked(parked[1]?.id ?? "", { newThread: true }) };
    assert.ok(p2.threads.has(newSent.threadId) && newSent.threadId !== target.id);
    p2.dropParked(parked[2]?.id ?? "");
    assert.throws(() => p2.dropParked(parked[2]?.id ?? ""), /no parked event/); // already handled
    await p2.idle();
    assert.deepEqual(seenP.map((e) => e.id).slice(1), [parked[1]?.id]);
    const state = (await (await get(panel2, "/api/state")).json()) as { inbox: { event: Event }[]; schedules: { text: string }[]; journal: { kind: string; id?: string }[]; connections: { mcp: { state: string }[]; jira: { state: string; login: { state: string } } } };
    assert.deepEqual(state.inbox.map((p) => p.event.id), [parked[3]?.id]);
    assert.deepEqual(state.schedules.map((s) => s.text), ["panel schedule"]);
    assert.ok(state.journal.some((r) => r.kind === "dropped" && r.id === parked[2]?.id));
    assert.deepEqual([state.connections.mcp[0]?.state, state.connections.jira.login.state], ["failed", "idle"]);
    // The info pages are data too; the page draws them.
    const pageOf = async <T>(name: string) => (await (await get(panel2, `/api/page/${name}`)).json()) as T;
    const status = await pageOf<StatusPage>("status");
    assert.deepEqual(status.schedules.map((x) => x.text), ["panel schedule"]);
    // A layer waiting for approval reaches the Status page even when its thread (and request) is gone.
    const layer = { box: "pending" as const, id: "L1", sha: "ccc", reason: "lost layer", threadId: "T9", since: new Date(0).toISOString() };
    assert.deepEqual(statusPage({ ...depsOf(p2), deployHistory: () => ({ queue: [layer], history: [] }) }).queue, [layer]);
    assert.deepEqual(await pageOf("followers"), { days: [] });
    assert.equal((await get(panel2, "/followers")).status, 200);
    assert.deepEqual(await pageOf("projects"), { projects: [] });
    assert.equal((await get(panel2, "/projects")).status, 200);
    const settings = await pageOf<SettingsPage>("settings");
    assert.deepEqual([settings.mcp[0]?.lastError, settings.jira.login.state], ["boom", "idle"]);
    assert.ok((await pageOf<{ records: string[] }>("journal")).records.some((r) => r.includes('"dropped"')));
    // Every view path serves the one app page (that the app itself builds: panel-bundle.ts).
    for (const path of ["/", "/status", "/settings", "/journal", `/threads/${target.id}`]) {
      const html = await (await get(panel2, path)).text();
      assert.ok(html.includes('<div id="root">') && html.includes('src="/app.js"'), `${path}: ${html.slice(0, 200)}`);
    }
    const fromApp = await get(panel2, "/app/status");
    assert.deepEqual([fromApp.status, fromApp.headers.get("location")], [302, "/status"]);
    const toNew = await get(panel2, "/threads/new");
    assert.deepEqual([toNew.status, toNew.headers.get("location")], [302, "/"]);
    // Regression caught: a chat page is served without the cookie, a typed message misses its thread or the page, an empty message is sent, or a turn's tool calls are not shown.
    assert.equal((await get(panel2, `/threads/${target.id}`, false)).status, 401);
    assert.equal((await get(panel2, "/api/threads/nope/view")).status, 404);
    assert.equal((await post(panel2, "/api/chat/send", { threadId: target.id, text: "  " })).status, 400);
    assert.equal((await post(panel2, "/api/chat/send", { threadId: target.id, text: "hello <from> web" })).status, 200);
    await p2.idle();
    assert.equal(seenP.at(-1)?.threadId, target.id);
    const viewOf = async (p: typeof panel2, id: string) => (await (await get(p, `/api/threads/${id}/view`)).json()) as { log: Item[]; requests: { id: string }[] };
    // The view is data the page draws: the words as typed, never markup made on the server.
    const chatLog = (await viewOf(panel2, target.id)).log;
    const typedAt = chatLog.findIndex((x) => x.kind === "msg" && x.side === "in" && x.text === "hello <from> web");
    const callsAt = chatLog.findIndex((x) => x.kind === "calls" && x.groups.some((g) => g.title === "Jira 작업"));
    assert.ok(callsAt !== -1 && callsAt < typedAt, JSON.stringify(chatLog)); // the tool calls sit under the turn that made them
    // A thread's view carries its own requests, not other threads'; the sidebar counts them.
    const pChat = await startPanel({ port: 0, token: "tok", deps: { ...depsOf(p2), requests: () => [{ id: "rq1", threadId: target.id, kind: "decision" as const, question: "ship it?", options: ["yes", "no"] }, { id: "rq2", threadId: "other", kind: "input" as const, question: "elsewhere?" }] }, log: (m) => logs.push(m) });
    assert.deepEqual((await viewOf(pChat, target.id)).requests.map((r) => r.id), ["rq1"]);
    const side = (await (await get(pChat, "/api/sidebar")).json()) as { live: unknown[]; ended: unknown[]; waiting: Record<string, number> };
    assert.equal(side.waiting[target.id], 1);
    await pChat.close();
    // Regression caught: archiving an idle open thread from the sidebar leaves the thread open.
    assert.ok(JSON.stringify(side.live).includes(newSent.threadId), JSON.stringify(side.live));
    const archived = await post(panel2, "/api/threads/close", { id: newSent.threadId });
    assert.deepEqual([archived.status, await archived.json()], [200, { ok: true, result: "archived" }]);
    assert.ok(!p2.threads.has(newSent.threadId) && p2.endedThreads(20).some((t) => t.id === newSent.threadId));
    assert.equal((await post(panel2, "/api/threads/close", { id: newSent.threadId })).status, 409); // no longer open
    // Regression caught: an ended thread's page 404s (its journal moved to archive/threads), or a message typed there is lost.
    p2.threads.archive(target.id, join(dir, "archive", "threads"));
    // Regression caught: once more than n threads have ended since, a topic's unread result leaves the list before its time.
    assert.deepEqual([p2.endedThreads(1).length, [newSent.threadId, target.id].every((id) => p2.endedThreads(1, 3_600_000).some((t) => t.id === id))], [1, true]);
    const endedLog = (await viewOf(panel2, target.id)).log;
    assert.ok(endedLog.some((x) => x.kind === "msg" && x.text === "hello <from> web") && endedLog.at(-1)?.id === "ended", JSON.stringify(endedLog));
    const sideEnded = (await (await get(panel2, "/api/sidebar")).json()) as { ended: unknown[] };
    assert.ok(JSON.stringify(sideEnded.ended).includes(target.id), JSON.stringify(sideEnded.ended));
    // Regression caught: the supervisor's health probe is refused for want of the panel cookie, so every deploy rolls back.
    const health = await get(panel2, "/healthz", false);
    assert.deepEqual([health.status, await health.text()], [200, "ok"]);
    // Regression caught: a panel link followed from a chat app arrives without the Strict cookie, and a signed-in browser is told "unauthorized".
    const follow = (path: string, mode = "navigate") => new Promise<{ status?: number; body: string }>((resolve, reject) => {
      // Not fetch: it sets Sec-Fetch-Mode itself.
      httpRequest({ host: "127.0.0.1", port: panel2.port, path, headers: { "Sec-Fetch-Mode": mode, "Sec-Fetch-Site": "cross-site" } }, (r) => {
        let body = "";
        r.on("data", (c: Buffer) => { body += c.toString("utf8"); }).on("end", () => resolve({ status: r.statusCode, body }));
      }).on("error", reject).end();
    });
    const first = await follow("/threads/abc");
    assert.ok(first.status === 200 && first.body.includes("location.replace(") && !first.body.includes("abc"), JSON.stringify(first));
    // Regression caught: a panel link whose path is //another.host/status sends the browser on to that host.
    let sentTo = "";
    const script = /<script>(.*)<\/script>/.exec((await follow("//evil.example/status")).body)?.[1] ?? "";
    new Function("location", script)({ origin: "https://panel.example", pathname: "//evil.example/status", hash: "#x", replace: (to: string) => { sentTo = new URL(to, "https://panel.example").href; } });
    assert.equal(sentTo, "https://panel.example//evil.example/status?again=1#x");
    // A signed-out browser stops at the second try, and nothing but a page is ever sent on.
    assert.deepEqual([(await follow("/threads/abc?again=1")).status, (await follow("/api/sidebar")).status, (await follow("/app.js")).status, (await follow("/threads/abc", "cors")).status], [401, 401, 401, 401]);
    const resumed = (await (await post(panel2, "/api/chat/send", { threadId: target.id, text: "again" })).json()) as { threadId: string };
    assert.ok(p2.threads.has(resumed.threadId) && resumed.threadId !== target.id);
    // Regression caught: a page that got no answer sends again, and its message opened a second conversation.
    {
      const begin = { id: "0000-1111-2222", newThread: true, text: "begin once" };
      const at = async () => ((await (await post(panel2, "/api/chat/send", begin)).json()) as { threadId: string }).threadId;
      const [a, b] = await Promise.all([at(), at()]);
      assert.deepEqual([b, await at()], [a, a]);
      // A file given to a process that is gone: the message is refused, not sent without it.
      assert.equal((await post(panel2, "/api/chat/send", { threadId: target.id, text: "see the file", uploads: ["gone"] })).status, 409);
    }
    await p2.idle();
    await panel2.close();
    assert.deepEqual(new Orchestrator({ router: new ScriptedRouter(() => "Unspecified"), interfaces: () => [], threadHandler: handlerP, unspecifiedFile: join(dir, "u.jsonl"), dataDir: dir, log: (m) => logs.push(m) }).inbox().map((p) => p.event.id), [parked[3]?.id]);
  }

  passed = true;
} finally {
  await finish(passed);
}
