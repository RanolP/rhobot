// Checks: durable. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Orchestrator } from "../../src/orchestrator/orchestrator.ts";
import type { Event } from "../../src/orchestrator/event.ts";
import type { Interface } from "../../src/interfaces/interface.ts";
import type { ThreadHandler } from "../../src/threads/thread-handler.ts";
import { ScriptedRouter } from "../../src/router/scripted.ts";
import { isoWeek, JsonlFile } from "../../src/durable/journal.ts";
import fs, { existsSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { readdir } from "node:fs/promises";
import { Requests } from "../../src/requests/requests.ts";
import { finish, logs, tmp, until } from "../check-light.ts";

let passed = false;
try {
  // Regression caught: a record is not on disk when append returns, so a power cut loses what the caller already moved past.
  {
    const file = join(tmp, "synced.jsonl");
    const atSync: string[] = [];
    const real = fs.fdatasyncSync;
    fs.fdatasyncSync = () => void atSync.push(fs.readFileSync(file, "utf8"));
    syncBuiltinESMExports();
    const journal = new JsonlFile(file);
    journal.append(1);
    journal.append(2);
    journal.close();
    fs.fdatasyncSync = real;
    syncBuiltinESMExports();
    assert.deepEqual(atSync, ["1\n", "1\n2\n"], "synced after each write");
    // Regression caught: a disk that filled up took half a line without an error, so a message counted as kept and was gone, and the next line was glued to it.
    const write = fs.writeSync;
    fs.writeSync = ((fd: number, bytes: Buffer) => write(fd, bytes, 0, 5)) as typeof fs.writeSync;
    syncBuiltinESMExports();
    const full = new JsonlFile(join(tmp, "full.jsonl"));
    assert.throws(() => full.append({ lost: true }), /only 5 of 14 bytes/);
    fs.writeSync = write;
    syncBuiltinESMExports();
    full.append(3);
    full.close();
    assert.deepEqual(new JsonlFile(join(tmp, "full.jsonl")).read(() => {}), [3]);
  }

  // Durability: each scenario gets a fresh dataDir; "crash" = an orchestrator abandoned without stop().
  const durableRouterCalls: string[] = [];
  const durableRouter = new ScriptedRouter(({ state, criteria }) => {
    durableRouterCalls.push(state.type);
    switch (state.type) {
      case "work": return Object.keys(criteria).find((label) => label.startsWith("thread:")) ?? "새 스레드";
      case "child": return "Null";
      case "thread-start": return "새 스레드";
      default: return "Unspecified";
    }
  });
  const workerSeen: { id: string; attempt: number }[] = [];
  const worker: ThreadHandler = {
    name: "worker",
    async receive(event, ctx) {
      workerSeen.push({ id: event.id, attempt: ctx.attempt });
      ctx.emit({ type: "child" }); // emitted on every attempt: dedup must absorb the repeat
      if (ctx.attempt === 1) await new Promise(() => {}); // never resolves: simulates a crash mid-receive
    },
  };
  const idleHandler: ThreadHandler = { name: "threads", receive() {} };
  const mk = (dataDir: string, options: { handler?: ThreadHandler; now?: () => number } = {}) =>
    new Orchestrator({ router: durableRouter, interfaces: () => [], threadHandler: options.handler ?? worker, unspecifiedFile: join(dataDir, "u.jsonl"), dataDir, log: (m) => logs.push(m), ...(options.now ? { now: options.now } : {}) });
  const logsBefore = logs.length;

  const dirA = join(tmp, "durable-a");
  const crashed = mk(dirA);
  crashed.start();
  const work = crashed.submit("check", { type: "work" });
  await until(() => workerSeen.length === 1, "worker to receive (and hang on) the event");
  const restarted = mk(dirA);
  restarted.start();
  await restarted.idle();

  // f. Regression caught: a crashed receive is lost, rerouted through the router, or redelivered with attempt still 1.
  assert.deepEqual(workerSeen, [{ id: work.id, attempt: 1 }, { id: work.id, attempt: 2 }]);
  assert.equal(durableRouterCalls.filter((t) => t === "work").length, 1);

  // g. Regression caught: a redelivered receive() re-emits its child and downstream sees it twice.
  assert.equal(durableRouterCalls.filter((t) => t === "child").length, 1);
  assert.ok(logs.some((m) => m.includes(`dropping re-emitted event ${work.id}.0`)));

  // h. Regression caught: an event already marked done is delivered again after restart.
  await restarted.stop();
  const third = mk(dirA);
  third.start();
  await third.idle();
  await third.stop();
  assert.equal(workerSeen.length, 2);
  assert.equal(durableRouterCalls.length, 2);

  // i. Regression caught: open threads or their backend sessions (incl. handoff) are forgotten across a restart.
  const dirB = join(tmp, "durable-b");
  const before = mk(dirB, { handler: idleHandler });
  before.start();
  before.submit("TelegramDM", { type: "thread-start" });
  await before.idle();
  const [opened] = before.threads.list();
  assert.ok(opened);
  before.threads.recordSession(opened.id, { backend: "claude", sessionId: "s1" });
  before.threads.recordSession(opened.id, { backend: "claude", sessionId: "s2", handoff: "summary of s1" });
  await before.stop();
  const after = mk(dirB, { handler: idleHandler });
  assert.deepEqual(after.threads.list(), [opened]);
  assert.deepEqual(after.threads.session(opened.id), { backend: "claude", sessionId: "s2", handoff: "summary of s1" });

  // j. Regression caught: a torn last line in the week file crashes startup or drops the valid events before it.
  const dirC = join(tmp, "durable-c");
  const goodEvent: Event = { id: "e1", type: "mystery", source: "check", payload: null, createdAt: new Date().toISOString() };
  await mkdir(join(dirC, "events"), { recursive: true });
  await writeFile(join(dirC, "events", `${isoWeek(Date.now())}.jsonl`), JSON.stringify({ kind: "event", event: goodEvent }) + '\n{"kind":"eve');
  const torn = mk(dirC);
  assert.ok(logs.some((m) => m.includes("skipping unparseable line")));
  torn.start();
  await torn.idle();
  torn.submit("check", { type: "mystery" }); // appends after the torn line; must stay parseable
  await torn.idle();
  await torn.stop();
  assert.equal((await readFile(join(dirC, "u.jsonl"), "utf8")).trim().split("\n").length, 2);
  const reread = mk(dirC);
  assert.equal(reread.threads.list().length, 0);
  assert.equal(logs.filter((m) => m.includes("skipping unparseable line")).length, 2);
  logs.splice(logsBefore); // the torn-line warnings above were expected

  // k. Regression caught: a week rollover loses a not-done event (or leaves it only in the archived file), or leaves the old week file unarchived.
  const dirD = join(tmp, "durable-d");
  let clock = Date.UTC(2026, 0, 5); // Monday of ISO week 2026-W02
  const seenBeforeK = workerSeen.length;
  const weekOne = mk(dirD, { now: () => clock });
  weekOne.start();
  const stuck = weekOne.submit("check", { type: "work" });
  await until(() => workerSeen.length === seenBeforeK + 1, "worker to hang on the week-one event");
  clock += 7 * 86_400_000;
  weekOne.submit("check", { type: "mystery" }); // first append of 2026-W03 rotates
  assert.deepEqual(await readdir(join(dirD, "archive", "events")), ["2026-W02.jsonl"]);
  assert.deepEqual(await readdir(join(dirD, "events")), ["2026-W03.jsonl"]);
  const weekThree = (await readFile(join(dirD, "events", "2026-W03.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(weekThree.some((r) => r.kind === "event" && r.event.id === stuck.id), "not-done event carried into the new week");
  assert.ok(weekThree.some((r) => r.kind === "routed" && r.id === stuck.id), "its routed record carried too");
  const weekTwo = mk(dirD, { now: () => clock });
  weekTwo.start();
  await weekTwo.idle();
  assert.deepEqual(workerSeen.slice(seenBeforeK).map((s) => [s.id, s.attempt]), [[stuck.id, 1], [stuck.id, 2]]);
  await weekTwo.stop();
  const afterK = mk(dirD, { now: () => clock });
  afterK.start();
  await afterK.idle();
  await afterK.stop();
  assert.equal(workerSeen.slice(seenBeforeK).length, 2, "redelivered once, not on every restart");

  // k2. Regression caught: a thread's history scans every week file for its bodies (the panel stalled for seconds per render)
  // instead of reading each at the locator its thread record carries, or a record without a locator (older history) loses its body.
  const dirLoc = join(tmp, "durable-locator");
  let locClock = Date.UTC(2026, 0, 5); // 2026-W02
  const locOrch = mk(dirLoc, { handler: idleHandler, now: () => locClock });
  locOrch.start();
  const locOpening = locOrch.submit("TelegramDM", { type: "thread-start" });
  await locOrch.idle();
  const [locThread] = locOrch.threads.list();
  assert.ok(locThread);
  locClock += 7 * 86_400_000;
  locOrch.submit("check", { type: "mystery" }); // rotates: the opening event, done, now lives only in the archived W02 file
  await locOrch.idle();
  await locOrch.stop();
  const threadFile = join(dirLoc, "threads", `${locThread.id}.jsonl`);
  const refRecord = (await readFile(threadFile, "utf8")).trim().split("\n").map((l) => JSON.parse(l)).find((r) => r.kind === "event");
  assert.equal(refRecord?.at?.week, "2026-W02");
  // A later line with the same id is what a scan would pick (last occurrence wins); the locator still names the original line.
  const archivedW02 = join(dirLoc, "archive", "events", "2026-W02.jsonl");
  await writeFile(archivedW02, (await readFile(archivedW02, "utf8")) + JSON.stringify({ kind: "event", event: { ...locOpening, payload: "scanned" } }) + "\n");
  assert.deepEqual(locOrch.threadLog(locThread.id)?.log.map((l) => [l.direction, l.event]), [["in", JSON.parse(JSON.stringify(locOpening))]], "read by locator, not by scan");
  const withRef = async (rewrite: (r: Record<string, unknown>) => Record<string, unknown>) =>
    writeFile(threadFile, (await readFile(threadFile, "utf8")).trim().split("\n").map((l) => JSON.parse(l)).map((r) => (r.kind === "event" ? rewrite(r) : r)).map((r) => JSON.stringify(r) + "\n").join(""));
  await withRef(({ at: _at, ...rest }) => rest);
  assert.deepEqual(locOrch.threadLog(locThread.id)?.log.map((l) => l.event.payload), ["scanned"], "a record without a locator resolves by scan");
  await withRef((r) => ({ ...r, at: { ...refRecord.at, offset: refRecord.at.offset + 1 } }));
  assert.deepEqual(locOrch.threadLog(locThread.id)?.log.map((l) => l.event.payload), ["scanned"], "a locator whose bytes moved falls back to the scan");

  // k3. Regression caught: the panel read and parsed a long thread's whole record again on every look at it (several a second).
  {
    const orch = mk(join(tmp, "durable-kept-log"), { handler: idleHandler });
    orch.start();
    orch.submit("TelegramDM", { type: "thread-start" });
    await orch.idle();
    const id = orch.threads.list()[0]!.id;
    const first = orch.threadLog(id);
    assert.ok(first !== undefined && first === orch.threadLog(id), "an unchanged record is not read again");
    orch.submit("check", { type: "work", threadId: id, payload: "next" });
    await orch.idle();
    const second = orch.threadLog(id);
    assert.ok(second?.log.some((l) => l.event.payload === "next"), "a new entry shows");
    assert.equal(second?.log[0]?.event, first.log[0]?.event, "a body it held is not read again");
    // The list of ended threads is kept between looks: it must still follow a thread ending and one reopening.
    assert.deepEqual(orch.endedThreads(5).map((t) => t.id), []);
    orch.closeThread(id);
    await orch.idle();
    assert.deepEqual(orch.endedThreads(5).map((t) => t.id), [id], "an ended thread is listed at once");
    const before = logs.length;
    assert.ok(orch.reviveThread(id));
    logs.splice(before); // says that it reopened
    assert.deepEqual(orch.endedThreads(5).map((t) => t.id), [], "a reopened one is not");
    await orch.stop();
  }

  // l. Regression caught: dedup state or done ids accumulate in memory (the old ever-growing id set) or dedup breaks without it.
  const dirE = join(tmp, "durable-e");
  const many = mk(dirE);
  many.start();
  for (let n = 0; n < 20; n++) many.submit("check", { type: "mystery", payload: n });
  await many.idle();
  assert.equal(many.deliveries.tracked(), 0, "no parent tracked once done");
  const seenBeforeL = workerSeen.length;
  const dropsBeforeL = logs.filter((m) => m.includes("dropping re-emitted")).length;
  const hung = many.submit("check", { type: "work" });
  await until(() => workerSeen.length === seenBeforeL + 1, "worker to hang");
  const manyRestarted = mk(dirE);
  manyRestarted.start();
  await manyRestarted.idle();
  assert.equal(logs.filter((m) => m.includes("dropping re-emitted")).length, dropsBeforeL + 1);
  assert.equal(manyRestarted.deliveries.tracked(), 0);
  assert.ok(logs.some((m) => m.includes(`${hung.id}.0`)));
  for (const instance of [many.deliveries, many]) {
    assert.equal(Object.values(instance).filter((v) => v instanceof Set || v instanceof Map || Array.isArray(v)).length, 0);
    assert.equal("has" in instance, false, "no ever-id membership query");
  }
  await manyRestarted.stop();

  // l2. Regression caught: a redelivered agent turn that acts in a different order than its cut-off attempt has its new
  // work dropped as "already emitted" (positional ids collide) while the tool reports success, so a split thread or message silently never happens.
  const dirDiverge = join(tmp, "durable-diverge");
  const divergeSeen: number[] = [];
  const diverging: ThreadHandler = {
    name: "worker",
    async receive(_event, ctx) {
      divergeSeen.push(ctx.attempt);
      if (ctx.attempt === 1) {
        ctx.emit({ type: "child", payload: "progress note" });
        await new Promise(() => {}); // cut off mid-turn
      }
      else ctx.emit({ type: "child", payload: "split off a thread" }); // the rerun saw its note went out; its first act is new work
    },
  };
  const childCallsBefore = durableRouterCalls.filter((t) => t === "child").length;
  const divergeFirst = mk(dirDiverge, { handler: diverging });
  divergeFirst.start();
  const diverge = divergeFirst.submit("check", { type: "work" });
  await until(() => divergeSeen.length === 1, "diverging worker to hang");
  const divergeAgain = mk(dirDiverge, { handler: diverging });
  divergeAgain.start();
  await divergeAgain.idle();
  const splitRouted = durableRouterCalls.filter((t) => t === "child").length - childCallsBefore;
  assert.equal(splitRouted, 2, "the rerun's new child is delivered, not dropped as a repeat of the note in slot .0");
  assert.ok(!logs.some((m) => m.includes(`dropping re-emitted event ${diverge.id}.0`)), "slot .0 held a different event, so nothing was a repeat there");
  await divergeAgain.stop();

  // m2. Regression caught: a thread with an unfinished turn is not reported busy (no "thinking..." in the panel), or stays busy after the turn ends.
  const dirBusy = join(tmp, "durable-busy");
  let releaseTurn!: () => void;
  const turnGate = new Promise<void>((resolve) => (releaseTurn = resolve));
  let turnStarted = false;
  const busyOrch = new Orchestrator({ router: new ScriptedRouter(() => "새 스레드"), interfaces: () => [], threadHandler: { name: "threads", async receive() { turnStarted = true; await turnGate; } }, unspecifiedFile: join(dirBusy, "u.jsonl"), dataDir: dirBusy, log: (m) => logs.push(m) });
  busyOrch.start();
  assert.equal(busyOrch.busyThreads().size, 0);
  busyOrch.submit("check", { type: "thread-start" });
  await until(() => turnStarted, "busy turn to start");
  const [busyThread] = busyOrch.threads.list();
  assert.ok(busyThread);
  assert.ok(busyOrch.busyThreads().has(busyThread.id));
  releaseTurn();
  await busyOrch.idle();
  assert.equal(busyOrch.busyThreads().has(busyThread.id), false);
  await busyOrch.stop();

  // m0. Regression caught: a message in the company Slack (an addressed-only interface) made it the user's place for
  // unaddressed messages; every later message from a mail or drive thread then failed there with "bad address undefined".
  {
    const dirUi = join(tmp, "durable-ui");
    const homeGot: string[] = [];
    const home: Interface = { name: "home", describe: "h", deliver(e) { homeGot.push(e.type); } };
    const work: Interface = { name: "work", describe: "w", addressedOnly: true, deliver() { throw new Error("work: bad address"); } };
    const uiOrch = new Orchestrator({ router: new ScriptedRouter(() => "Unspecified"), interfaces: () => [home, work], threadHandler: idleHandler, unspecifiedFile: join(dirUi, "u.jsonl"), dataDir: dirUi, log: (m) => logs.push(m) });
    uiOrch.start();
    uiOrch.submit("home", { type: "said" });
    await uiOrch.idle();
    uiOrch.submit("work", { type: "said" });
    await uiOrch.idle();
    assert.equal(JSON.parse(await readFile(join(dirUi, "user-interface.json"), "utf8")).interface, "home");
    await uiOrch.stop();
  }

  // m. Regression caught: archive moves journals of a destination that still has an undelivered event, or leaves them behind when all are done.
  const dirF = join(tmp, "durable-f");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let gateOpen = false;
  const gated: Interface = { name: "gated", describe: "g", async deliver() { gateOpen = true; await gate; } };
  const gatedRouter = new ScriptedRouter(({ state }) => (state.type === "thread-start" ? "새 스레드" : "Unspecified"));
  // Archiving a thread closes its open requests through the onArchive hook.
  const archiveReqs = new Requests(join(dirF, "requests.jsonl"), () => {});
  const archiver = new Orchestrator({ onArchive: (id) => { for (const r of archiveReqs.all()) if (r.threadId === id) archiveReqs.close(r.id); }, router: gatedRouter, interfaces: () => [gated], threadHandler: idleHandler, unspecifiedFile: join(dirF, "u.jsonl"), dataDir: dirF, log: (m) => logs.push(m) });
  archiver.start();
  archiver.submit("check", { type: "hold", target: { interface: "gated" } });
  await until(() => gateOpen, "gated interface to receive");
  assert.throws(() => archiver.archive("interface:gated"), /not done/);
  assert.ok(existsSync(join(dirF, "deliveries", "interface%3Agated.jsonl")));
  release();
  await archiver.idle();
  archiver.archive("interface:gated");
  assert.equal(existsSync(join(dirF, "deliveries", "interface%3Agated.jsonl")), false);
  assert.ok(existsSync(join(dirF, "archive", "deliveries", "interface%3Agated.jsonl")));
  archiver.submit("check", { type: "thread-start" });
  await archiver.idle();
  const [archivedThread] = archiver.threads.list();
  assert.ok(archivedThread);
  const archiveReq = archiveReqs.open(archivedThread.id, "input", "still there?");
  const keepReq = archiveReqs.open("other-thread", "input", "unrelated");
  archiver.archive(`thread:${archivedThread.id}`);
  assert.ok(existsSync(join(dirF, "archive", "threads", `${archivedThread.id}.jsonl`)));
  assert.equal(existsSync(join(dirF, "threads", `${archivedThread.id}.jsonl`)), false);
  assert.equal(archiver.threads.has(archivedThread.id), false);
  assert.deepEqual(archiveReqs.all().map((r) => r.id), [keepReq.id]);
  assert.equal(archiveReqs.get(archiveReq.id), undefined);
  archiveReqs.stop();
  await archiver.stop();

  // n. Regression caught: a crash after a child's event record but before its emitted record drops the child or delivers it twice.
  const dirG = join(tmp, "durable-g");
  const iso = (value: unknown) => JSON.stringify(value) + "\n";
  const mkEvent = (id: string, type: string): Event => ({ id, type, source: "check", payload: null, createdAt: new Date().toISOString() });
  await mkdir(join(dirG, "events"), { recursive: true });
  await mkdir(join(dirG, "threads"), { recursive: true });
  await mkdir(join(dirG, "deliveries"), { recursive: true });
  await writeFile(join(dirG, "threads", "t1.jsonl"), iso({ kind: "opened", createdAt: new Date().toISOString(), origin: { interface: "Orchestrator" } }));
  await writeFile(join(dirG, "events", `${isoWeek(Date.now())}.jsonl`),
    iso({ kind: "event", event: mkEvent("p1", "work") }) + iso({ kind: "routed", id: "p1", destination: "thread:t1" }) + iso({ kind: "event", event: mkEvent("p1.0", "child") }));
  await writeFile(join(dirG, "deliveries", "thread%3At1.jsonl"), iso({ kind: "attempt", id: "p1" }));
  const childCallsBeforeN = durableRouterCalls.filter((t) => t === "child").length;
  const seenBeforeN = workerSeen.length;
  const crashedBetween = mk(dirG);
  crashedBetween.start();
  await crashedBetween.idle();
  await crashedBetween.stop();
  assert.deepEqual(workerSeen.slice(seenBeforeN), [{ id: "p1", attempt: 2 }]);
  assert.equal(durableRouterCalls.filter((t) => t === "child").length, childCallsBeforeN + 1);
  assert.ok(logs.some((m) => m.includes("dropping re-emitted event p1.0")));

  passed = true;
} finally {
  await finish(passed);
}
