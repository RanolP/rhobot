// Checks: the panel's Jira login, and its answer, busy and close states over HTTP. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { startPanel } from "../../src/panel/panel.ts";
import { finish, logs, until } from "../check-light.ts";
import { get, post } from "../check-panel.ts";

let passed = false;
try {
  // bu. Regression caught: the panel's Jira login runs without the cookie, lets a second login start while one is running, skips the site choice (or saves the wrong site), never leaves waiting-for-browser after the 5 min timeout, or the client keeps the old site/session after login.
  {
    const { JiraLogin } = await import("../../src/jira/login.ts");
    const saved: Record<string, unknown>[] = [];
    let releaseLogin = undefined as (() => void) | undefined;
    const forced: (boolean | undefined)[] = [];
    let resets = 0;
    const fakeAuth = {
      async login(o: { openBrowser: (url: string) => void | Promise<void>; force?: boolean; timeoutMs?: number }) {
        forced.push(o.force);
        await o.openBrowser("https://auth.example/authorize?x=1");
        await new Promise<void>((resolve, reject) => {
          releaseLogin = resolve;
          setTimeout(() => reject(new Error("no authorization code arrived in time")), o.timeoutMs).unref();
        });
        return { client_id: "c", endpoints: { register: "r", authorize: "a", token: "t" } };
      },
      async credentials() { return saved.at(-1) as never; },
      async save(c: Record<string, unknown>) { saved.push(c); },
    };
    const loginLogs: string[] = []; // the timeout cases fail on purpose and log it
    const release = () => releaseLogin?.();
    const opened: string[] = [];
    const mkLogin = (sites: { id: string; url: string }[], timeoutMs = 5000) => new JiraLogin({ auth: fakeAuth as never, sites: async () => sites, openBrowser: (u) => opened.push(u), reset: () => { resets++; }, timeoutMs, log: (m) => loginLogs.push(m) });
    const one = mkLogin([{ id: "cloud-1", url: "https://one.atlassian.net" }]);
    const baseDeps = { inbox: () => [], threads: () => [], schedules: () => [], requests: () => [], answer: () => false, close: () => false, journal: () => [], mcp: () => [], mcpLogin: { state: () => ({ state: "idle" as const }), start: () => undefined }, sources: () => [], jira: async () => ({ state: "not-logged-in" as const }), conversation: () => undefined, uiAction: () => false, endedThreads: () => [], closeThread: () => undefined, toolCalls: async () => new Map(), composing: () => false, busy: () => new Set<string>(), chatSend: () => "" };
    const pj = await startPanel({ port: 0, token: "tok", deps: { ...baseDeps, jiraLogin: one }, log: (m) => logs.push(m) });
    const postJ = (path: string, body: unknown, cookie = true) => post(pj, path, body, cookie);
    const stateJ = async () => ((await (await get(pj, "/api/state")).json()) as { connections: { jira: { login: { state: string; url?: string; site?: string; sites?: unknown[]; error?: string } } } }).connections.jira.login;
    assert.equal((await postJ("/api/jira/login", {}, false)).status, 401);
    assert.equal((await stateJ()).state, "idle");
    assert.equal((await postJ("/api/jira/login", { force: true })).status, 200);
    assert.deepEqual([(await stateJ()).state, (await stateJ()).url], ["waiting-for-browser", "https://auth.example/authorize?x=1"]);
    assert.deepEqual(opened, ["https://auth.example/authorize?x=1"]);
    assert.equal((await postJ("/api/jira/login", {})).status, 409); // one login at a time
    assert.equal(forced[0], true);
    releaseLogin?.();
    await until(() => one.state().state === "ok", "the one-site login to finish");
    assert.deepEqual(await stateJ(), { state: "ok", site: "https://one.atlassian.net" });
    assert.equal(saved.at(-1)?.["cloud_id"], "cloud-1");
    assert.ok(resets >= 2);
    assert.equal((await postJ("/api/jira/login", {})).status, 200); // a finished login can be followed by another
    releaseLogin?.();
    await until(() => one.state().state === "ok", "the second login");
    await pj.close();

    const many = mkLogin([{ id: "c-a", url: "https://a.atlassian.net" }, { id: "c-b", url: "https://b.atlassian.net" }]);
    const pm = await startPanel({ port: 0, token: "tok", deps: { ...baseDeps, jiraLogin: many }, log: (m) => logs.push(m) });
    const postM = (path: string, body: unknown) => post(pm, path, body);
    assert.equal((await postM("/api/jira/site", { siteId: "c-a" })).status, 409); // nothing to choose yet
    assert.equal((await postM("/api/jira/login", {})).status, 200);
    releaseLogin?.();
    await until(() => many.state().state === "choose-site", "the site choice");
    assert.equal((await postM("/api/jira/login", {})).status, 409);
    assert.equal((await postM("/api/jira/site", { siteId: "nope" })).status, 409);
    assert.equal((await postM("/api/jira/site", { siteId: "c-b" })).status, 200);
    await until(() => many.state().state === "ok", "the chosen site to be saved");
    assert.equal(saved.at(-1)?.["cloud_id"], "c-b");
    await pm.close();
    // The panel's answer buttons reach the request store: the open request takes its option, anything else is refused.
    const answered: string[] = [];
    const pa = await startPanel({ port: 0, token: "tok", deps: { ...baseDeps, threads: () => [{ id: "t1", origin: { interface: "cli" } }] as never, jiraLogin: one, requests: () => [{ id: "r1", threadId: "t1", kind: "decision" as const, question: "deploy?", options: ["deploy", "discard"] }], answer: (id, text) => id === "r1" && ["deploy", "discard"].includes(text) && answered.push(`${id}:${text}`) > 0 }, log: (m) => logs.push(m) });
    const postA = (body: unknown) => post(pa, "/api/requests/answer", body);
    assert.deepEqual(((await (await get(pa, "/api/sidebar")).json()) as { waiting: Record<string, number> }).waiting, { t1: 1 }); // the sidebar only counts; answering happens on the thread's chat page
    assert.equal((await postA({ id: "r1", text: "discard" })).status, 200);
    assert.equal((await postA({ id: "r9", text: "discard" })).status, 409);
    assert.equal((await postA({ id: "r1" })).status, 400);
    assert.deepEqual(answered, ["r1:discard"]);
    await pa.close();
    // A busy thread says so in its chat view and in the sidebar; both go when the turn ends.
    const busySet = new Set<string>(["t1"]);
    const pb = await startPanel({ port: 0, token: "tok", deps: { ...baseDeps, threads: () => [{ id: "t1", origin: { interface: "cli" } }] as never, conversation: (id: string) => (id === "t1" ? { open: true, log: [] } : undefined) as never, jiraLogin: one, busy: () => busySet }, log: (m) => logs.push(m) });
    const getB = async (path: string) => (await get(pb, path)).json() as Promise<{ busy?: string[] | boolean }>;
    assert.equal((await getB("/api/threads/t1/view")).busy, true);
    assert.deepEqual((await getB("/api/sidebar")).busy, ["t1"]);
    busySet.delete("t1");
    assert.equal((await getB("/api/threads/t1/view")).busy, false);
    assert.deepEqual((await getB("/api/sidebar")).busy, []);
    await pb.close();
    // The close button reaches the store: an open request closes (200), an unknown one is refused (409).
    const closedIds: string[] = [];
    const pc = await startPanel({ port: 0, token: "tok", deps: { ...baseDeps, jiraLogin: one, close: (id) => id === "r1" && closedIds.push(id) > 0 }, log: (m) => logs.push(m) });
    const postC = (body: unknown) => post(pc, "/api/requests/close", body);
    assert.equal((await postC({ id: "r1" })).status, 200);
    assert.equal((await postC({ id: "r9" })).status, 409);
    assert.deepEqual(closedIds, ["r1"]);
    await pc.close();

    // Time passes when the check says so: no login waits for it, and none runs out of it on a busy machine.
    const realTimeout = globalThis.setTimeout;
    const limits: { ms: number; end: () => void }[] = [];
    // Only the two limits given below: the closed panels' connections still set timers of their own.
    globalThis.setTimeout = ((end: () => void, ms: number) => ([50, 80].includes(ms) ? (limits.push({ ms, end }), { unref() {} }) : realTimeout(end, ms))) as never;
    try {
      const slow = mkLogin([{ id: "x", url: "u" }], 50);
      slow.start(false);
      await until(() => limits.length === 1, "the login to wait for its code");
      assert.deepEqual([slow.state().state, limits[0]?.ms], ["waiting-for-browser", 50]);
      limits[0]?.end();
      await until(() => slow.state().state === "failed", "the login timeout");
      assert.match((slow.state() as { error: string }).error, /in time/);
      const undecided = mkLogin([{ id: "a", url: "a" }, { id: "b", url: "b" }], 80);
      undecided.start(false);
      await until(() => limits.length === 2, "the second login to wait for its code");
      release();
      await until(() => undecided.state().state === "choose-site", "the choice");
      assert.deepEqual(limits.map((x) => x.ms), [50, 80, 80]);
      limits[2]?.end();
      await until(() => undecided.state().state === "failed", "the unanswered site choice to time out");
    } finally {
      globalThis.setTimeout = realTimeout;
    }
  }
  passed = true;
} finally {
  await finish(passed);
}
