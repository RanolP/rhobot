// Checks: plugins. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Orchestrator } from "../../src/orchestrator/orchestrator.ts";
import type { Event } from "../../src/orchestrator/event.ts";
import { PluginDirectory } from "../../src/plugins/loader.ts";
import { ScriptedRouter } from "../../src/router/scripted.ts";
import { isoWeek } from "../../src/durable/journal.ts";
import { isRule, orderRules, Pipeline, type Rule } from "../../src/orchestrator/pipeline.ts";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { FileWatcher, fileDebounce } from "../../src/sources/files.ts";
import { rssDebounce } from "../../src/sources/watch.ts";
import { SUPERVISOR_SOURCE, deployRoute } from "../../src/supervisor/deploy-route.ts";
import { createWebChat } from "../../src/interfaces/web-chat.ts";
import { McpHub, IDLE_MS } from "../../src/mcp/hub.ts";
import { parseMcpServers, parseSources } from "../../src/config/settings.ts";
import { createAgentThread, type AgentBackend, type AgentTools } from "../../src/threads/agent-thread.ts";
import { toolCatalog } from "../../src/threads/tools.ts";
import { tmp, unspecifiedFile, logs, until, routed, router, plugins, finish } from "./fixture.ts";

/**
 * Resolves once the directory's watcher delivers events. macOS FSEvents starts its stream asynchronously, so an edit right after
 * start() can be lost for good (no wait is long enough); a probe plugin is rewritten until it loads, then removed.
 */
async function watching(dir: string, loaded: PluginDirectory): Promise<void> {
  const seen = () => loaded.rules.some((r) => r.name === "watch-probe");
  const deadline = Date.now() + 15_000;
  for (let n = 0; !seen(); n++) {
    if (Date.now() > deadline) assert.fail(`no watch events from ${dir}`);
    await writeFile(join(tmp, "watch-probe.new"), `export default { name: "watch-probe", evaluate() { return "pass"; } }; // ${n}`);
    await rename(join(tmp, "watch-probe.new"), join(dir, "99-watch-probe.js"));
    for (let i = 0; i < 25 && !seen(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await rm(join(dir, "99-watch-probe.js"));
  await until(() => !seen(), "watch probe to unload");
}

let passed = false;
try {
  // ba. Regression caught: rule plugins do not load in file-name order or do not hot reload, or the first non-pass verdict does not win.
  const rulesDir = join(tmp, "rule-plugins");
  const rulePlugin = (name: string, verdict: string) => `export default { name: "${name}", evaluate() { return ${verdict}; } };`;
  await mkdir(rulesDir, { recursive: true });
  await writeFile(join(rulesDir, "20-debounce.js"), rulePlugin("debounce", '{ key: "k", quietMs: 5, maxWaitMs: 50 }'));
  await writeFile(join(rulesDir, "10-first.js"), rulePlugin("first", '"pass"'));
  await writeFile(join(rulesDir, "30-drop.js"), rulePlugin("drop", '"drop"'));
  const rulePlugins = new PluginDirectory(rulesDir, (m) => logs.push(m));
  await rulePlugins.start();
  await until(() => rulePlugins.rules.length === 3, "rule plugins to load");
  assert.deepEqual(rulePlugins.rules.map((r) => r.name), ["first", "debounce", "drop"]);
  const probe = { id: "p", type: "x", source: "s", payload: null, createdAt: "" };
  assert.deepEqual(rulePlugins.rules.map((r) => r.evaluate(probe)), ["pass", { key: "k", quietMs: 5, maxWaitMs: 50 }, "drop"]);
  await watching(rulesDir, rulePlugins);
  // Written aside and renamed in: a watcher that read a half-written file would log a load failure.
  await writeFile(join(tmp, "20-debounce.js.new"), rulePlugin("debounce", '"drop"'));
  await rename(join(tmp, "20-debounce.js.new"), join(rulesDir, "20-debounce.js"));
  await until(() => rulePlugins.rules[1]?.evaluate(probe) === "drop", "rule hot reload");
  assert.equal(rulePlugins.interfaces.length, 0);
  await rulePlugins.stop();

  // bab. Regression caught: a reload leaves the old version running (no dispose, or dispose after the new start), a broken edit
  // disposes the last good version, or deleting a file or stopping the directory does not dispose what is loaded.
  const lifeDir = join(tmp, "life-plugins");
  await mkdir(lifeDir, { recursive: true });
  const life: string[] = [];
  (globalThis as { __life?: string[] }).__life = life;
  const lifePlugin = (v: string) => `export default { name: "life", evaluate() { return "pass"; }, start() { globalThis.__life.push("start ${v}"); }, dispose() { globalThis.__life.push("dispose ${v}"); } };`;
  const writeAside = async (name: string, text: string) => {
    await writeFile(join(tmp, `${name}.new`), text);
    await rename(join(tmp, `${name}.new`), join(lifeDir, name));
  };
  await writeFile(join(lifeDir, "life.js"), lifePlugin("v1"));
  await writeFile(join(lifeDir, "other.js"), `export default { name: "other", evaluate() { return "pass"; }, dispose() { globalThis.__life.push("dispose other"); } };`);
  const lifePlugins = new PluginDirectory(lifeDir, (m) => logs.push(m));
  await lifePlugins.start();
  await until(() => lifePlugins.rules.length === 2 && life.includes("start v1"), "lifecycle plugins to load");
  await watching(lifeDir, lifePlugins);
  await writeAside("life.js", lifePlugin("v2"));
  await until(() => life.includes("start v2"), "lifecycle reload");
  assert.deepEqual(life, ["start v1", "dispose v1", "start v2"]);
  await writeAside("life.js", "export default {");
  await until(() => logs.some((m) => m.startsWith("plugin life.js not loaded")), "broken edit reported");
  logs.splice(0, logs.length, ...logs.filter((m) => !m.startsWith("plugin life.js not loaded"))); // expected
  assert.deepEqual(life, ["start v1", "dispose v1", "start v2"]);
  assert.equal(lifePlugins.rules.length, 2);
  await rm(join(lifeDir, "other.js"));
  await until(() => life.includes("dispose other"), "deleted plugin disposed");
  assert.equal(lifePlugins.rules.length, 1);
  await lifePlugins.stop();
  assert.deepEqual(life, ["start v1", "dispose v1", "start v2", "dispose other", "dispose v2"]);
  assert.equal(lifePlugins.rules.length, 0);

  // bac. Regression caught: rule priority is ignored (a high-priority plugin cannot run before built-ins), equal priorities lose
  // their given order, or a rule with a non-numeric priority is accepted.
  const prio = (name: string, verdict: ReturnType<Rule["evaluate"]>, priority?: number): Rule => (priority === undefined ? { name, evaluate: () => verdict } : { name, priority, evaluate: () => verdict });
  assert.deepEqual(orderRules([prio("a", "pass"), prio("b", "pass", 10), prio("c", "pass"), prio("d", "pass", -5), prio("e", "pass", 10)]).map((r) => r.name), ["b", "e", "a", "c", "d"]);
  const prioLogs: string[] = [];
  const prioPipe = new Pipeline({ rules: () => [prio("builtin", { route: { thread: "t1" } }), prio("late", "pass", -1), prio("urgent", "drop", 100)], release: () => {}, log: (m) => prioLogs.push(m) });
  assert.equal(prioPipe.accept({ id: "p1", type: "x", source: "s", payload: null, createdAt: "" }), "drop");
  const noUrgent = new Pipeline({ rules: () => [prio("late", "drop", -1), prio("builtin", { route: { thread: "t1" } })], release: () => {}, log: (m) => prioLogs.push(m) });
  assert.deepEqual(noUrgent.accept({ id: "p2", type: "x", source: "s", payload: null, createdAt: "" }), { route: { thread: "t1" } });
  prioPipe.stop();
  noUrgent.stop();
  assert.deepEqual(prioLogs, []);
  assert.equal(isRule({ name: "n", priority: "high", evaluate() { return "pass"; } }), false);
  assert.equal(isRule({ name: "n", priority: Number.NaN, evaluate() { return "pass"; } }), false);
  assert.equal(isRule({ name: "n", priority: 3, evaluate() { return "pass"; } }), true);

  // Pipeline scenarios: rules by event type; routes everything to Null so only the router's view and the journal matter.
  const rulesByType: { [type: string]: ReturnType<Rule["evaluate"]> } = {};
  const pipeRule: Rule = { name: "by-type", evaluate: (e) => rulesByType[e.type] ?? "pass" };
  const pipeRouter = new ScriptedRouter(() => "Null");
  const pipeOrch = (dir: string, router = pipeRouter) => new Orchestrator({ router, interfaces: () => [], rules: () => [pipeRule], unspecifiedFile: join(dir, "u.jsonl"), dataDir: dir, log: (m) => logs.push(m) });
  const batchesOf = (router: ScriptedRouter) => router.requests.filter((r) => r.state.type === "batch").map((r) => (r.state.payload as { key: string; events: Event[] }));

  // bb. Regression caught: a dropped event still reaches the router, or is not journaled as dropped (it would come back after a restart).
  rulesByType["spam"] = "drop";
  const dirDrop = join(tmp, "durable-drop");
  const dropOrch = pipeOrch(dirDrop);
  dropOrch.start();
  dropOrch.submit("src", { type: "spam", payload: "buy now" });
  dropOrch.submit("src", { type: "fine", payload: "hello" });
  await dropOrch.idle();
  assert.deepEqual(pipeRouter.requests.map((r) => r.state.type), ["fine"]);
  await dropOrch.stop();
  assert.ok((await readFile(join(dirDrop, "events", `${isoWeek(Date.now())}.jsonl`), "utf8")).includes('"kind":"dropped"'));
  const dropAgain = pipeOrch(dirDrop, new ScriptedRouter(() => "Null"));
  dropAgain.start();
  await dropAgain.idle();
  await dropAgain.stop();
  delete rulesByType["spam"];

  // bc. Regression caught: a quiet period does not release the buffer (or releases one event per request instead of one batch).
  rulesByType["quiet"] = { key: "q", quietMs: 60, maxWaitMs: 10_000 };
  const quietRouter = new ScriptedRouter(() => "Null");
  const quietOrch = pipeOrch(join(tmp, "durable-quiet"), quietRouter);
  quietOrch.start();
  quietOrch.submit("src", { type: "quiet", payload: 1 });
  quietOrch.submit("src", { type: "quiet", payload: 2 });
  await quietOrch.idle();
  assert.equal(batchesOf(quietRouter).length, 0); // still held
  assert.equal(quietRouter.requests.length, 0);
  await until(() => batchesOf(quietRouter).length === 1, "quiet release");
  await new Promise((resolve) => setTimeout(resolve, 150));
  const [quietBatch] = batchesOf(quietRouter);
  assert.equal(batchesOf(quietRouter).length, 1);
  assert.equal(quietBatch?.key, "q");
  assert.deepEqual(quietBatch?.events.map((e) => e.payload), [1, 2]);
  await quietOrch.stop();
  delete rulesByType["quiet"];

  // bd. Regression caught: a steady trickle of events postpones the release forever (maxWaitMs ignored while quietMs keeps resetting).
  rulesByType["trickle"] = { key: "t", quietMs: 10_000, maxWaitMs: 1_000 }; // well past the three submits, also on a loaded machine
  const maxRouter = new ScriptedRouter(() => "Null");
  const maxOrch = pipeOrch(join(tmp, "durable-max"), maxRouter);
  maxOrch.start();
  const trickleStart = Date.now();
  for (let i = 0; i < 3; i++) {
    maxOrch.submit("src", { type: "trickle", payload: i });
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  await until(() => batchesOf(maxRouter).length === 1, "max-wait release");
  assert.ok(Date.now() - trickleStart < 5000);
  assert.deepEqual(batchesOf(maxRouter)[0]?.events.map((e) => e.payload).slice(0, 3), [0, 1, 2]);
  await maxOrch.stop();
  delete rulesByType["trickle"];

  // be. Regression caught: after a restart the debounce buffer is lost (journaled, unreleased events vanish) or released members come back a second time.
  rulesByType["held"] = { key: "h", quietMs: 10_000, maxWaitMs: 10_000 };
  const dirBuf = join(tmp, "durable-buffer");
  const buf1 = pipeOrch(dirBuf, new ScriptedRouter(() => "Null"));
  buf1.start();
  buf1.submit("src", { type: "held", payload: "a" });
  buf1.submit("src", { type: "held", payload: "b" });
  await buf1.idle();
  await buf1.stop(); // crash stand-in: the buffer was only in memory
  rulesByType["held"] = { key: "h", quietMs: 40, maxWaitMs: 10_000 };
  const bufRouter = new ScriptedRouter(() => "Null");
  const buf2 = pipeOrch(dirBuf, bufRouter);
  buf2.start();
  await until(() => batchesOf(bufRouter).length === 1, "rebuilt buffer to release");
  assert.deepEqual(batchesOf(bufRouter)[0]?.events.map((e) => e.payload), ["a", "b"]);
  await buf2.idle();
  await buf2.stop();
  const buf3Router = new ScriptedRouter(() => "Null");
  const buf3 = pipeOrch(dirBuf, buf3Router);
  buf3.start();
  await buf3.idle();
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(buf3Router.requests.length, 0); // members were finished by the release, the batch by its delivery
  await buf3.stop();
  delete rulesByType["held"];

  // be2. Regression caught: a buffer rebuilt after a restart waits its whole maxWaitMs again, so frequent deploys postpone a long window forever;
  // or an overdue buffer is released before the other replayed events join it.
  const oldBatches: Event[][] = [];
  const oldPipe = new Pipeline({ rules: () => [prio("hold", { key: "o", quietMs: 3_600_000, maxWaitMs: 3_600_000 })], release: (_, events) => oldBatches.push(events), log: (m) => logs.push(m) });
  const hoursAgo = new Date(Date.now() - 2 * 3_600_000).toISOString();
  oldPipe.accept({ id: "o1", type: "x", source: "s", payload: 1, createdAt: hoursAgo });
  await new Promise((resolve) => setTimeout(resolve, 20));
  oldPipe.accept({ id: "o2", type: "x", source: "s", payload: 2, createdAt: hoursAgo });
  await until(() => oldBatches.length === 1, "overdue buffer to release");
  assert.deepEqual(oldBatches[0]?.map((e) => e.id), ["o1", "o2"]);
  oldPipe.stop();

  // be3. Regression caught: feed news wakes its thread every hour again, or a cafe board's post waits for the news window.
  const rssRule = rssDebounce();
  const rssHold = (url: string) => rssRule.evaluate({ id: "r", type: "rss.item", source: "Watch", payload: { url }, createdAt: "" });
  const cafe = "https://apis.naver.com/cafe-web/cafe2/ArticleListV2dot1.json?search.clubid=1";
  assert.deepEqual(rssHold("https://example.com/rss"), { key: "rss", quietMs: 10_800_000, maxWaitMs: 10_800_000 });
  assert.deepEqual(rssHold(cafe), { key: `rss:${cafe}`, quietMs: 120_000, maxWaitMs: 600_000 });

  // bf. Regression caught: events arriving while a thread is mid-turn start their own turns instead of merging into one prompt for the next turn.
  const bfPrompts: string[] = [];
  let bfRelease: (() => void) | undefined;
  const bfBackend: AgentBackend = {
    async run({ prompt }) {
      bfPrompts.push(prompt);
      if (bfPrompts.length === 1) await new Promise<void>((resolve) => { bfRelease = resolve; });
      return { sessionId: "bf", text: "", usage: {} };
    },
  };
  const bfRouter = new ScriptedRouter(() => { const [t] = bfOrch.threads.list(); return t === undefined ? "새 스레드" : `thread:${t.id}`; });
  const bfDir = join(tmp, "durable-bf");
  const bfOrch: Orchestrator = new Orchestrator({ router: bfRouter, interfaces: () => [], threadHandler: createAgentThread(bfBackend), unspecifiedFile: join(bfDir, "u.jsonl"), dataDir: bfDir, log: (m) => logs.push(m) });
  bfOrch.start();
  bfOrch.submit("src", { type: "first", payload: "one" });
  await until(() => bfPrompts.length === 1, "first turn to start");
  bfOrch.submit("src", { type: "second", payload: "two" });
  bfOrch.submit("src", { type: "third", payload: "three" });
  await until(() => bfRouter.requests.length === 3, "mid-turn events to be routed");
  assert.equal(bfPrompts.length, 1); // the thread is busy: they wait
  bfRelease?.();
  await bfOrch.idle();
  assert.equal(bfPrompts.length, 2);
  assert.match(bfPrompts[1] ?? "", /^\[event [^\]]+\] batch\n[\s\S]*"two"[\s\S]*"three"/);
  await bfOrch.stop();

  // bg. Regression caught: each thread (or call) starts its own server process, an idle server is never stopped, or a stopped one is not restarted by the next call.
  let hubNow = 1_000_000;
  const hubSecrets: { [name: string]: string } = { "fx-token": "s3cret" };
  const hub = new McpHub({ secret: async (name) => hubSecrets[name], now: () => hubNow, log: (m) => logs.push(m) });
  await hub.configure({ fx: { command: process.execPath, args: [fileURLToPath(new URL("../fixtures/pid-mcp.ts", import.meta.url))], env: { TOKEN: { secret: "fx-token" } } } });
  // What sessions do with the hub (the guard, the work-only chat, the command line) is checked with the mcp tool in deploy.ts.
  const threadTool = (threadId: string) => toolCatalog({ tools: {} as AgentTools, deps: { hub }, threadId }).find((t) => t.name === "mcp")!;
  const threadA = threadTool("a"), threadB = threadTool("b");
  const pidOf = async (thread: typeof threadA) => Number(await thread.run({ line: "fx pid" }));
  assert.deepEqual((await hub.listTools()).map((t) => t.name).sort(), ["fx__echo", "fx__pid"]);
  assert.deepEqual(hub.running(), ["fx"]); // listing started it once
  const [pidA, pidB] = await Promise.all([pidOf(threadA), pidOf(threadB)]);
  assert.equal(pidA, pidB);
  assert.notEqual(pidA, process.pid);
  assert.equal(await threadB.run({ line: "fx echo --text hi" }), "hi");
  await assert.rejects(hub.callTool("nope__x", {}), /unknown tool/);
  hubNow += IDLE_MS - 1;
  await hub.sweep();
  assert.deepEqual(hub.running(), ["fx"]);
  hubNow += 1;
  await hub.sweep();
  assert.deepEqual(hub.running(), []);
  await until(() => { try { process.kill(pidA, 0); return false; } catch { return true; } }, "idle server process to exit");
  assert.equal((await hub.listTools()).length, 2);
  assert.deepEqual(hub.running(), []); // the cached tool list does not wake it
  const pidAfter = await pidOf(threadB);
  assert.notEqual(pidAfter, pidA);
  assert.deepEqual(hub.running(), ["fx"]);
  // Hot reload: a changed entry stops its process, a removed one drops its tools.
  await hub.configure({});
  assert.deepEqual(hub.running(), []);
  assert.equal((await hub.listTools()).length, 0);
  await hub.stop();
  assert.equal(logs.filter((m) => m.startsWith("mcp server fx:")).length, 4); // started, stopped (idle), started, stopped (config change); expected lines
  for (let i = logs.length - 1; i >= 0; i--) if (/^mcp server(s| fx):/.test(logs[i] ?? "")) logs.splice(i, 1);
  // Settings: the .mcp.json entry format, secrets by reference only.
  assert.deepEqual(parseMcpServers("s", { a: { command: "x", args: ["1"], env: { K: { secret: "k" } } }, b: { url: "https://h/mcp", headers: { Authorization: { secret: "tok" } } } }), { a: { command: "x", args: ["1"], env: { K: { secret: "k" } } }, b: { url: "https://h/mcp", headers: { Authorization: { secret: "tok" } } } });
  assert.throws(() => parseMcpServers("s", { "a__b": { command: "x" } }), /server names/);
  assert.throws(() => parseMcpServers("s", { a: { url: "https://h", headers: { X: 5 } } }), /secret/);
  assert.throws(() => parseMcpServers("s", { a: {} }), /command/);
  // bq. Regression caught: a server without Dynamic Client Registration cannot use the public client its docs publish for Claude Code
  // (.mcp.json oauth {clientId, callbackPort}): the entry is refused, or the login registers, or listens on 8765 instead of the client's port.
  assert.deepEqual(parseMcpServers("s", { sl: { url: "https://h/mcp", oauth: { clientId: "1.2", callbackPort: 3118 } } }), { sl: { url: "https://h/mcp", oauth: { clientId: "1.2", callbackPort: 3118 } } });
  assert.throws(() => parseMcpServers("s", { sl: { url: "https://h/mcp", oauth: { clientId: "1.2", port: 1 } } }), /only clientId and callbackPort/);
  {
    const free = await new Promise<number>((resolve) => { const s = createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as AddressInfo).port; s.close(() => resolve(p)); }); });
    const secrets = new Map<string, string>();
    const store = { get: async (n: string) => secrets.get(n), set: async (n: string, v: string) => void secrets.set(n, v) };
    const fake = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const j = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
      if (url === "https://pub.test/.well-known/oauth-protected-resource/mcp") return j({ resource: "https://pub.test/mcp", authorization_servers: ["https://pub.test"] });
      if (url === "https://pub.test/.well-known/oauth-authorization-server") return j({ authorization_endpoint: "https://pub.test/authorize", token_endpoint: "https://pub.test/token" });
      if (url === "https://pub.test/token") {
        const form = new URLSearchParams(String(init?.body ?? ""));
        assert.equal(form.get("client_id"), "1.2");
        assert.equal(form.get("client_secret"), null);
        return j({ access_token: "xoxp", refresh_token: "r" });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    const hubFor = new McpHub({ secret: async () => undefined, store, fetch: fake, log: () => undefined });
    await hubFor.configure({ sl: { url: "https://pub.test/mcp", oauth: { clientId: "1.2", callbackPort: free } } });
    let redirectSeen = "";
    const creds = await hubFor.oauth("sl")!.login({ force: true, openBrowser: async (href) => {
      const u = new URL(href);
      assert.equal(u.searchParams.get("client_id"), "1.2");
      redirectSeen = u.searchParams.get("redirect_uri") ?? "";
      const cb = new URL(redirectSeen);
      cb.hostname = "127.0.0.1";
      cb.searchParams.set("code", "c");
      cb.searchParams.set("state", u.searchParams.get("state") as string);
      await (await globalThis.fetch(cb)).text();
    } });
    assert.equal(redirectSeen, `http://localhost:${free}/callback`);
    assert.equal(creds.access_token, "xoxp");
  }
  assert.deepEqual(parseSources("s", { files: [{ path: "/a", recursive: true }], watch: [{ url: "https://h/f", kind: "rss", everyMin: 5 }] }), { files: [{ path: "/a", recursive: true }], watch: [{ url: "https://h/f", kind: "rss", everyMin: 5 }] });
  assert.throws(() => parseSources("s", { watch: [{ url: "https://h", kind: "x", everyMin: 5 }] }), /kind/);
  assert.throws(() => parseSources("s", { files: [{ path: "rel" }] }), /absolute/);

  // bh. Regression caught: a burst of file writes reaches the router as many events instead of one batch (or file.changed loses its root/path/change).
  const watchedDir = join(tmp, "watched");
  await mkdir(watchedDir, { recursive: true });
  const fileRouter = new ScriptedRouter(() => "Null");
  const fileOrch = new Orchestrator({ router: fileRouter, interfaces: () => [], rules: () => [fileDebounce(200, 5000)], unspecifiedFile: join(tmp, "durable-files", "u.jsonl"), dataDir: join(tmp, "durable-files"), log: (m) => logs.push(m) });
  fileOrch.start();
  const fileWatcher = new FileWatcher({ emit: (input) => fileOrch.submit("FileWatcher", input), log: (m) => logs.push(m) });
  fileWatcher.configure([{ path: watchedDir, recursive: true }]);
  // macOS FSEvents starts its stream asynchronously: a write right after watch() can be missed, so let the stream come up first.
  await new Promise((resolve) => setTimeout(resolve, 300));
  for (const name of ["a.txt", "b.txt", "c.txt"]) await writeFile(join(watchedDir, name), name);
  await until(() => fileRouter.requests.some((r) => r.state.type === "batch"), "file batch");
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(fileRouter.requests.length, 1);
  const fileBatch = fileRouter.requests[0]?.state.payload as { key: string; events: { type: string; payload: { root: string; path: string; change: string } }[] };
  assert.equal(fileBatch.key, `file:${watchedDir}`);
  assert.ok(fileBatch.events.length >= 3 && fileBatch.events.every((e) => e.type === "file.changed" && e.payload.root === watchedDir));
  assert.deepEqual([...new Set(fileBatch.events.map((e) => e.payload.path))].sort(), ["a.txt", "b.txt", "c.txt"].map((n) => join(watchedDir, n)));
  assert.ok(fileBatch.events.some((e) => e.payload.change === "add"));
  fileWatcher.stop();
  await fileOrch.stop();

  // bdr. Regression caught: a deploy result with no open thread is placed by the router (wherever it likes) instead of the fixed
  // route: success is dropped (no new thread, no agent turn), failure goes to a new web chat thread.
  {
    const drDir = join(tmp, "durable-deploy-route");
    const drRouter = new ScriptedRouter(() => "Null");
    const drTurns: Event[] = [];
    const drOrch = new Orchestrator({ router: drRouter, interfaces: () => [], builtinInterfaces: [createWebChat().iface], rules: () => [deployRoute()], threadHandler: { name: "threads", receive(event) { drTurns.push(event); } }, unspecifiedFile: join(drDir, "u.jsonl"), dataDir: drDir, log: (m) => logs.push(m) });
    drOrch.start();
    drOrch.submit(SUPERVISOR_SOURCE, { type: "deploy.succeeded", payload: { result: "ok", sha: "0123456789abcdef" } });
    await drOrch.idle();
    assert.equal(drTurns.length, 0);
    assert.equal(drRouter.requests.length, 0);
    assert.equal(drOrch.threads.list().length, 0);
    const bad = drOrch.submit(SUPERVISOR_SOURCE, { type: "deploy.failed", payload: { result: "failed", sha: "fedcba9876543210", stage: "check" } });
    await drOrch.idle();
    assert.deepEqual(drTurns.map((e) => e.id), [bad.id]);
    assert.deepEqual(drOrch.threads.origin(drTurns[0]?.threadId ?? ""), { interface: "WebChat", address: bad.id.slice(0, 8) });
    assert.equal(drRouter.requests.length, 0);
    // An open requester still gets its result directly, past the rule.
    const requester = drTurns[0]?.threadId ?? "";
    drOrch.submit(SUPERVISOR_SOURCE, { type: "deploy.succeeded", threadId: requester, payload: { result: "ok", sha: "aaaaaaaa" } });
    await drOrch.idle();
    assert.equal(drTurns.at(-1)?.threadId, requester);
    assert.equal(drTurns.length, 2);
    await drOrch.stop();
  }

  passed = true;
} finally {
  await finish(passed);
}
