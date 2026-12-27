// Checks: schedules. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { parseAt, Scheduler, type Schedule } from "../../src/scheduler/scheduler.ts";
import { finish, logs, tmp } from "../check-light.ts";

let passed = false;
try {
  // au. Regression caught: a schedule never fires when due, fires early, fires twice, or is lost across a restart.
  let schedClock = Date.parse("2026-12-01T00:00:00+09:00");
  const firedAt: Schedule[] = [];
  const schedFile = join(tmp, "sched", "schedules.jsonl");
  const makeScheduler = () => new Scheduler({ file: schedFile, now: () => schedClock, fire: (s) => firedAt.push(s), log: (m) => logs.push(m) });
  const sched1 = makeScheduler();
  const inTen = sched1.add("thr", { in: "10m", text: "ten minutes" });
  sched1.add("thr", { at: "2026-12-01T09:00", text: "nine KST" });
  const cancelled = sched1.add("thr", { in: "1h", text: "never" });
  assert.equal(sched1.cancel("other", cancelled.id), false); // another thread cannot cancel it
  assert.equal(sched1.cancel("thr", cancelled.id), true);
  assert.deepEqual(sched1.list("thr").map((s) => [s.text, s.next]), [["ten minutes", "2026-12-01T00:10:00.000+09:00"], ["nine KST", "2026-12-01T09:00:00.000+09:00"]]);
  sched1.stop();
  const sched2 = makeScheduler(); // restart
  schedClock += 9 * 60_000;
  sched2.tick();
  assert.equal(firedAt.length, 0);
  schedClock += 60_000;
  sched2.tick();
  sched2.tick();
  assert.deepEqual(firedAt.map((s) => [s.id, s.threadId, s.text]), [[inTen.id, "thr", "ten minutes"]]);
  schedClock = Date.parse("2026-12-01T09:00:00+09:00");
  sched2.tick();
  assert.deepEqual(firedAt.map((s) => s.text), ["ten minutes", "nine KST"]); // zone-less "at" means Asia/Seoul
  assert.deepEqual(sched2.list("thr"), []);
  assert.throws(() => sched2.add("thr", { in: "10m", cron: "* * * * *", text: "x" }), /exactly one/);
  assert.throws(() => sched2.add("thr", { cron: "not cron", text: "x" }), /cron/);
  sched2.stop();

  // av. Regression caught: recurrences missed while down are lost, or fire once per missed run instead of once at startup.
  firedAt.length = 0;
  schedClock = Date.parse("2026-12-01T00:00:00+09:00");
  const schedCron = new Scheduler({ file: join(tmp, "sched", "cron.jsonl"), now: () => schedClock, fire: (s) => firedAt.push(s), log: (m) => logs.push(m) });
  schedCron.add("thr", { cron: "0 9 * * *", text: "daily" });
  schedCron.stop();
  schedClock = Date.parse("2026-12-04T12:00:00+09:00"); // three 09:00 runs missed
  const schedCron2 = new Scheduler({ file: join(tmp, "sched", "cron.jsonl"), now: () => schedClock, fire: (s) => firedAt.push(s), log: (m) => logs.push(m) });
  schedCron2.start();
  schedCron2.tick();
  assert.equal(firedAt.length, 1);
  assert.equal(schedCron2.list("thr")[0]?.next, "2026-12-05T09:00:00.000+09:00");
  schedCron2.stop();
  const schedCron3 = new Scheduler({ file: join(tmp, "sched", "cron.jsonl"), now: () => schedClock, fire: (s) => firedAt.push(s), log: (m) => logs.push(m) });
  schedCron3.start();
  assert.equal(firedAt.length, 1); // the fire survived the restart: not repeated
  schedCron3.stop();

  // av1. Regression caught: a schedule waiting on another thread (after) fires by time or for some other thread, is lost on
  // restart, fires twice, or comes without what happened there.
  const afterFired: unknown[] = [];
  const makeAfter = () => new Scheduler({ file: join(tmp, "sched", "after.jsonl"), now: () => schedClock, fire: (s, cause) => afterFired.push([s.text, cause]), log: (m) => logs.push(m) });
  const schedAf = makeAfter();
  assert.throws(() => schedAf.add("thr", { after: "thr", text: "self" }), /own deploys/);
  assert.throws(() => schedAf.add("thr", { after: "w", in: "1h", text: "x" }), /exactly one/);
  schedAf.add("thr", { after: "w", text: "canvas" });
  schedAf.stop();
  schedClock += 86_400_000;
  const schedAf2 = makeAfter();
  schedAf2.start();
  schedAf2.threadDone({ thread: "other", what: "ended" });
  assert.deepEqual([afterFired.length, schedAf2.list("thr")[0]?.after, schedAf2.list("thr")[0]?.next], [0, "w", null]);
  schedAf2.threadDone({ thread: "w", what: "deploy.succeeded", sha: "abc" });
  schedAf2.threadDone({ thread: "w", what: "ended" });
  assert.deepEqual(afterFired, [["canvas", { thread: "w", what: "deploy.succeeded", sha: "abc" }]]);
  schedAf2.stop();
  const schedAf3 = makeAfter();
  assert.deepEqual(schedAf3.list("thr"), []);
  schedAf3.stop();

  // av2. Regression caught: a schedule's skill is dropped on persist, or missing from the list / the fired schedule.
  firedAt.length = 0;
  schedClock = Date.parse("2026-12-01T00:00:00+09:00");
  const schedSk = new Scheduler({ file: join(tmp, "sched", "skill.jsonl"), now: () => schedClock, fire: (s) => firedAt.push(s), log: (m) => logs.push(m) });
  schedSk.add("thr", { cron: "0 9 * * *", text: "morning", skill: "morning-digest" });
  schedSk.add("thr", { in: "1h", text: "plain" });
  schedSk.stop();
  schedClock = Date.parse("2026-12-01T10:00:00+09:00");
  const schedSk2 = new Scheduler({ file: join(tmp, "sched", "skill.jsonl"), now: () => schedClock, fire: (s) => firedAt.push(s), log: (m) => logs.push(m) });
  assert.equal(schedSk2.list("thr").find((s) => s.text === "morning")?.skill, "morning-digest");
  assert.equal(schedSk2.list("thr").find((s) => s.text === "plain")?.skill, undefined);
  schedSk2.start();
  assert.equal(firedAt.find((s) => s.text === "morning")?.skill, "morning-digest");
  schedSk2.stop();

  // av3. Regression caught: a paused schedule still falls due, the pause is lost on restart, or a resumed cron fires the runs it missed.
  firedAt.length = 0;
  schedClock = Date.parse("2026-12-01T00:00:00+09:00");
  const schedPz = new Scheduler({ file: join(tmp, "sched", "pause.jsonl"), now: () => schedClock, fire: (s) => firedAt.push(s), log: (m) => logs.push(m) });
  const pz = schedPz.add("thr", { cron: "0 9 * * *", text: "daily" });
  assert.equal(schedPz.pause("other", pz.id, true), false);
  assert.equal(schedPz.pause("thr", pz.id, true), true);
  assert.deepEqual([schedPz.list("thr")[0]?.next, schedPz.list("thr")[0]?.paused], [null, true]);
  schedPz.stop();
  schedClock = Date.parse("2026-12-03T12:00:00+09:00");
  const schedPz2 = new Scheduler({ file: join(tmp, "sched", "pause.jsonl"), now: () => schedClock, fire: (s) => firedAt.push(s), log: (m) => logs.push(m) });
  schedPz2.start();
  assert.equal(firedAt.length, 0);
  schedPz2.pause("thr", pz.id, false);
  schedPz2.tick();
  assert.equal(firedAt.length, 0);
  assert.deepEqual([schedPz2.list("thr")[0]?.next, schedPz2.list("thr")[0]?.paused], ["2026-12-04T09:00:00.000+09:00", undefined]);
  schedPz2.stop();

  // av4. Regression caught: a run's reported outcome is lost on restart, lands on another thread's schedule, or is reported before any run.
  schedClock = Date.parse("2026-12-01T00:00:00+09:00");
  const schedOc = new Scheduler({ file: join(tmp, "sched", "outcome.jsonl"), now: () => schedClock, fire: () => {}, log: (m) => logs.push(m) });
  const oc = schedOc.add("thr", { cron: "0 9 * * *", text: "daily" });
  assert.equal(schedOc.report("thr", oc.id, false, "login expired"), false);
  schedOc.run("thr", oc.id);
  assert.equal(schedOc.report("other", oc.id, false), false);
  assert.equal(schedOc.report("thr", oc.id, false, "login expired"), true);
  schedOc.stop();
  const schedOc2 = new Scheduler({ file: join(tmp, "sched", "outcome.jsonl"), now: () => schedClock, fire: () => {}, log: (m) => logs.push(m) });
  assert.deepEqual(schedOc2.history(oc.id).map((r) => [r.by, r.ok, r.note]), [["manual", false, "login expired"]]);
  assert.equal(schedOc2.list("thr")[0]?.runs?.[0]?.note, "login expired");
  // av5. Regression caught: a cron whose owner thread closed fires into a new thread (the router places it) that cannot report,
  // pause or cancel it, so every run's outcome is lost. The thread that takes the run adopts the schedule, across a restart.
  assert.equal(schedOc2.adopt("new", oc.id), false);
  assert.equal(schedOc2.adopt(oc.id, "new"), true);
  assert.equal(schedOc2.adopt(oc.id, "new"), false);
  assert.equal(schedOc2.report("thr", oc.id, true), false);
  assert.equal(schedOc2.report("new", oc.id, true, "no slack"), true);
  schedOc2.stop();
  const schedOc3 = new Scheduler({ file: join(tmp, "sched", "outcome.jsonl"), now: () => schedClock, fire: () => {}, log: (m) => logs.push(m) });
  assert.equal(schedOc3.list("new")[0]?.id, oc.id);
  assert.equal(schedOc3.list("thr").length, 0);
  assert.equal(schedOc3.history(oc.id).at(-1)?.note, "no slack");
  schedOc3.stop();
  // A bare date (agents often give agenda expires as a day) is 09:00 KST, not an error.
  assert.equal(parseAt("2027-03-31"), Date.parse("2027-03-31T09:00+09:00"));
  assert.throws(() => parseAt("next week"));
  passed = true;
} finally {
  await finish(passed);
}
