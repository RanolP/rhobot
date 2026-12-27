// Checks: the rules that hold, drop, batch and order events before the router. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { mock } from "node:test";
import { isoWeek } from "../../src/durable/journal.ts";
import { createWebChat } from "../../src/interfaces/web-chat.ts";
import type { Event } from "../../src/orchestrator/event.ts";
import { Orchestrator } from "../../src/orchestrator/orchestrator.ts";
import { isRule, orderRules, Pipeline, type Rule } from "../../src/orchestrator/pipeline.ts";
import { ScriptedRouter } from "../../src/router/scripted.ts";
import { rssDebounce } from "../../src/sources/watch.ts";
import { SUPERVISOR_SOURCE, deployRoute } from "../../src/supervisor/deploy-route.ts";
import { finish, logs, tmp } from "../check-light.ts";

// How long events are held is the subject, so the clock is ours.
mock.timers.enable({ apis: ["setTimeout"] });

let passed = false;
try {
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
  mock.timers.tick(60);
  await quietOrch.idle();
  mock.timers.tick(10_000); // nothing left to release
  await quietOrch.idle();
  const [quietBatch] = batchesOf(quietRouter);
  assert.equal(batchesOf(quietRouter).length, 1);
  assert.equal(quietBatch?.key, "q");
  assert.deepEqual(quietBatch?.events.map((e) => e.payload), [1, 2]);
  await quietOrch.stop();
  delete rulesByType["quiet"];

  // bd. Regression caught: a steady trickle of events postpones the release forever (maxWaitMs ignored while quietMs keeps resetting).
  rulesByType["trickle"] = { key: "t", quietMs: 10_000, maxWaitMs: 1_000 };
  const maxRouter = new ScriptedRouter(() => "Null");
  const maxOrch = pipeOrch(join(tmp, "durable-max"), maxRouter);
  maxOrch.start();
  for (let i = 0; i < 3; i++) {
    maxOrch.submit("src", { type: "trickle", payload: i });
    await maxOrch.idle();
    mock.timers.tick(300);
  }
  assert.equal(batchesOf(maxRouter).length, 0);
  mock.timers.tick(100); // 1 s after the first
  await maxOrch.idle();
  assert.equal(batchesOf(maxRouter).length, 1);
  assert.deepEqual(batchesOf(maxRouter)[0]?.events.map((e) => e.payload), [0, 1, 2]);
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
  await buf2.idle();
  mock.timers.tick(40);
  await buf2.idle();
  assert.equal(batchesOf(bufRouter).length, 1);
  assert.deepEqual(batchesOf(bufRouter)[0]?.events.map((e) => e.payload), ["a", "b"]);
  await buf2.stop();
  const buf3Router = new ScriptedRouter(() => "Null");
  const buf3 = pipeOrch(dirBuf, buf3Router);
  buf3.start();
  await buf3.idle();
  mock.timers.tick(10_000);
  await buf3.idle();
  assert.equal(buf3Router.requests.length, 0); // members were finished by the release, the batch by its delivery
  await buf3.stop();
  delete rulesByType["held"];

  // be2. Regression caught: a buffer rebuilt after a restart waits its whole maxWaitMs again, so frequent deploys postpone a long window forever;
  // or an overdue buffer is released before the other replayed events join it.
  const oldBatches: Event[][] = [];
  const oldPipe = new Pipeline({ rules: () => [prio("hold", { key: "o", quietMs: 3_600_000, maxWaitMs: 3_600_000 })], release: (_, events) => oldBatches.push(events), log: (m) => logs.push(m) });
  const hoursAgo = new Date(Date.now() - 2 * 3_600_000).toISOString();
  oldPipe.accept({ id: "o1", type: "x", source: "s", payload: 1, createdAt: hoursAgo });
  mock.timers.tick(20);
  oldPipe.accept({ id: "o2", type: "x", source: "s", payload: 2, createdAt: hoursAgo });
  assert.equal(oldBatches.length, 0);
  mock.timers.tick(980);
  assert.equal(oldBatches.length, 1);
  assert.deepEqual(oldBatches[0]?.map((e) => e.id), ["o1", "o2"]);
  oldPipe.stop();

  // be3. Regression caught: feed news wakes its thread every hour again, or a cafe board's post waits for the news window.
  const rssRule = rssDebounce();
  const rssHold = (url: string) => rssRule.evaluate({ id: "r", type: "rss.item", source: "Watch", payload: { url }, createdAt: "" });
  const cafe = "https://apis.naver.com/cafe-web/cafe2/ArticleListV2dot1.json?search.clubid=1";
  assert.deepEqual(rssHold("https://example.com/rss"), { key: "rss", quietMs: 10_800_000, maxWaitMs: 10_800_000 });
  assert.deepEqual(rssHold(cafe), { key: `rss:${cafe}`, quietMs: 120_000, maxWaitMs: 600_000 });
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
