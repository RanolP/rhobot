// Checks: the panel in front of a real orchestrator, over HTTP. One page, route or stream alone: panel-*.ts, with check-panel.ts.
// Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { Orchestrator } from "../../src/orchestrator/orchestrator.ts";
import type { Event } from "../../src/orchestrator/event.ts";
import type { ThreadHandler } from "../../src/threads/thread-handler.ts";
import { ScriptedRouter } from "../../src/router/scripted.ts";
import { Scheduler } from "../../src/scheduler/scheduler.ts";
import { type SettingsPage, startPanel, statusPage, type StatusPage } from "../../src/panel/panel.ts";
import type { Item } from "../../src/panel/log-types.ts";
import type { WorkLog } from "../../src/panel/work.ts";
import { foldSurfaces, showSurfaces, validateA2ui } from "../../src/threads/a2ui.ts";
import { ThreadRegistry } from "../../src/orchestrator/threads.ts";
import { finish, logs, tmp, until } from "../check-light.ts";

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
      chatSend: (to: { threadId: string } | { newThread: true }, text: string) => {
        const id = "threadId" in to && o.threads.has(to.threadId) ? to.threadId : o.threads.open({ interface: "WebChat" }).id;
        o.submit("WebChat", { type: "webchat.message", threadId: id, payload: { text } });
        return id;
      },
    });
    /** Read to its end (but a stream, which has none): an answer looked at for its status alone keeps its socket open after the server closed. */
    const whole = async (asked: Promise<Response>) => {
      const got = await asked;
      return got.headers.get("content-type")?.startsWith("text/event-stream") ? got : new Response(await got.arrayBuffer(), { status: got.status, headers: got.headers });
    };
    const post = (panel: { port: number }, path: string, body: unknown, cookie = true) =>
      whole(fetch(`http://127.0.0.1:${panel.port}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: "rhobot_panel=tok" } : {}) }, body: JSON.stringify(body) }));
    const get = (panel: { port: number }, path: string, cookie = true) => whole(fetch(`http://127.0.0.1:${panel.port}${path}`, { redirect: "manual", headers: cookie ? { Cookie: "rhobot_panel=tok" } : {} }));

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
    // An app with a window: listed for the canvas; what the user sets in it is kept a path at a time beside what the agent
    // changes, moves the work stamp, starts no turn and outlives a restart; the agent reads it back.
    {
      const app = await startPanel({ port: 0, token: "tok", deps: { ...depsOf(p1), uiEdit: (id: string, message: unknown) => p1.threads.has(id) && (p1.threads.recordUi(id, message), true) }, log: (m) => logs.push(m) });
      const maker = p1.threads.open({ interface: "Console" }).id;
      const say = (...messages: unknown[]) => showSurfaces(messages, [...p1.threads.ui(maker)], (m) => p1.threads.recordUi(maker, m));
      const create = { version: "1.0", createSurface: { surfaceId: "plan", metadata: { window: "동선" }, dataModel: { rows: [{ done: false }, { done: false }], by: "bus" } } };
      say(create);
      const work = async () => (await (await get(app, `/api/work?id=${maker}`)).json()) as WorkLog;
      assert.deepEqual((await work()).apps, [], "an app is out before it has anything in it");
      say({ version: "1.0", updateComponents: { surfaceId: "plan", components: [{ id: "root", component: "Text", text: "x" }] } }, { version: "1.0", createSurface: { surfaceId: "once", components: [{ id: "root", component: "Text", text: "y" }] } });
      const made = await work();
      assert.deepEqual(made.apps?.map((a) => [a.id, a.title]), [["plan", "동선"]]);
      const [turns, edit] = [seenP.length, (body: object) => post(app, "/api/ui/edit", { threadId: maker, surfaceId: "plan", ...body })];
      const saved = await edit({ edits: [{ path: "/rows/1/done", value: true }] });
      const { rev } = (await saved.json()) as { rev?: number };
      say({ version: "1.0", updateDataModel: { surfaceId: "plan", path: "/by", value: "train" } });
      const after = await work();
      assert.deepEqual(after.apps?.[0]?.dataModel, { rows: [{ done: false }, { done: true }], by: "train" });
      assert.ok(after.stamp !== made.stamp && typeof rev === "number" && rev > (made.apps?.[0]?.rev ?? 0) && (after.apps?.[0]?.rev ?? 0) > rev);
      assert.equal(seenP.length, turns);
      assert.deepEqual([(await edit({ edits: [{ path: "rows", value: 1 }] })).status, (await edit({ edits: "x" })).status, (await edit({ surfaceId: "gone", edits: [] })).status, (await post(app, "/api/ui/edit", { threadId: maker, surfaceId: "plan", edits: [] }, false)).status], [400, 400, 404, 401]);
      const kept = p1.threads.ui(maker).length;
      assert.match(say({ version: "1.0", updateComponents: { surfaceId: "plan", components: [] } }), /Nothing changed[\s\S]*window "동선"[\s\S]*"done":true/);
      assert.throws(() => say({ version: "1.0", updateDataModel: { surfaceId: "plan", path: "/by", value: "x" } }, { version: "1.0", updateDataModel: { surfaceId: "typo", value: 1 } }), /no surface typo.*open: plan, once/);
      assert.throws(() => say({ version: "1.0", createSurface: { surfaceId: "z", metadata: { window: " " } } }), /metadata\.window/);
      assert.equal(p1.threads.ui(maker).length, kept, "a read or a refused call left something behind");
      assert.deepEqual(foldSurfaces(new ThreadRegistry(join(dir, "threads"), () => {}).ui(maker)).find((s) => s.id === "plan")?.dataModel, after.apps?.[0]?.dataModel);
      say({ version: "1.0", deleteSurface: { surfaceId: "plan" } });
      assert.deepEqual((await work()).apps, []);
      // Regression caught: the agent says a part is there while it stands below what the window shows.
      const html = (height?: number) => [{ id: "roll", component: "Html", html: "<p>x</p>", ...(height === undefined ? {} : { height }) }];
      assert.match(say({ version: "1.0", createSurface: { surfaceId: "tall", components: html(1200) } }), /"roll" is 1200px high.*below the fold/);
      assert.match(say({ version: "1.0", updateComponents: { surfaceId: "tall", components: html(1300) } }), /1300px high/);
      for (const quiet of [{ updateDataModel: { surfaceId: "tall", value: { a: 1 } } }, { updateComponents: { surfaceId: "tall", components: [] } }, { updateComponents: { surfaceId: "tall", components: html(400) } }, { updateComponents: { surfaceId: "tall", components: html() } }]) {
        assert.doesNotMatch(say({ version: "1.0", ...quiet }), /below the fold/);
      }
      say({ version: "1.0", deleteSurface: { surfaceId: "tall" } });
      await app.close();
    }
    // The view carries the stream's stamp, so a thread switch (which reconnects the stream and gets the stamp pushed at
    // once) does not read the same view twice.
    const viewStamp = ((await (await get(panel1, `/api/threads/${target.id}/view`)).json()) as { stamp?: string }).stamp;
    assert.equal(typeof viewStamp, "string");
    const streamRes = await get(panel1, `/api/stream?thread=${target.id}`);
    const reader = (streamRes.body as ReadableStream<Uint8Array>).getReader();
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
    // Every view path serves the one app page (that the app itself builds: panel-app.ts).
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
    const resumed = (await (await post(panel2, "/api/chat/send", { threadId: target.id, text: "again" })).json()) as { threadId: string };
    assert.ok(p2.threads.has(resumed.threadId) && resumed.threadId !== target.id);
    await p2.idle();
    {
      // The user's slips: each on its own conversation's canvas, the shelf's beside all of them, an empty chat's gone along with its first message.
      const slip = (id: string, thread: string, more: object = {}) => ({ id: `slip-${id}-0`, thread, x: 1, y: 2, text: id, at: "2026-12-20T00:00:00.000Z", ...more });
      const put = async (s: object) => (await post(panel2, "/api/slips", { put: s })).status;
      const on = async (thread: string) => ((await (await get(panel2, `/api/slips?thread=${thread}`)).json()) as { slips: { text: string; thread: string; image?: string; file?: string }[] }).slips;
      assert.deepEqual([await put(slip("mine", "th-a")), await put(slip("other", "th-b")), await put(slip("shelf", "")), await put(slip("early", "new"))], [200, 200, 200, 200]);
      assert.deepEqual((await on("th-a")).map((s) => s.text), ["mine", "shelf"]);
      // Moved onto another canvas it leaves the first; thrown away it is on none, and put again it is back.
      await put(slip("shelf", "th-b"));
      assert.deepEqual([(await on("th-a")).map((s) => s.text), (await on("th-b")).map((s) => s.text)], [["mine"], ["other", "shelf"]]);
      const picture = { image: `data:image/png;base64,${Buffer.from("png").toString("base64")}` };
      assert.equal(await put(slip("pic", "th-c", picture)), 200);
      const [pic] = await on("th-c");
      assert.ok(pic?.image?.startsWith("/api/slips/image?id=") && pic.file === undefined, JSON.stringify(pic));
      await post(panel2, "/api/slips", { drop: "slip-pic-0" });
      assert.deepEqual(await on("th-c"), []);
      await put(slip("pic", "th-c", { image: pic?.image }));
      const shown = await get(panel2, (await on("th-c"))[0]?.image ?? "");
      assert.deepEqual([shown.status, shown.headers.get("content-type"), await shown.text()], [200, "image/png", "png"]);
      // It shows this panel's pictures only, and a file of the host's is never named by the browser.
      for (const bad of [slip("x", "th-a", { image: "https://elsewhere.example/a.png" }), slip("x", "th-a", { image: "/api/state" }), slip("x", "../a"), { ...slip("x", "th-a"), x: "1" }]) assert.equal(await put(bad), 400, JSON.stringify(bad));
      await put(slip("file", "th-d", { file: "/etc/hosts" }));
      assert.equal((await get(panel2, "/api/slips/image?id=slip-file-0")).status, 404);
      const begun = (await (await post(panel2, "/api/chat/send", { newThread: true, fresh: true, text: "begin" })).json()) as { threadId: string };
      assert.deepEqual([(await on("new")).length, (await on(begun.threadId)).map((s) => s.text)], [0, ["early"]]);
      await p2.idle();
    }
    await panel2.close();
    assert.deepEqual(new Orchestrator({ router: new ScriptedRouter(() => "Unspecified"), interfaces: () => [], threadHandler: handlerP, unspecifiedFile: join(dir, "u.jsonl"), dataDir: dir, log: (m) => logs.push(m) }).inbox().map((p) => p.event.id), [parked[3]?.id]);
  }

  passed = true;
} finally {
  await finish(passed);
}
