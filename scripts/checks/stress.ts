// Checks: stress (failures that build up until rhobot looks). Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { KeptMap } from "../../src/durable/kept.ts";
import { stampOutput, tailLog } from "../../src/observers/process-log.ts";
import { Stress, type StressEntry, type StressWake } from "../../src/drive/stress.ts";
import { stressSignature } from "../../src/drive/stress-signature.ts";
import { Latency } from "../../src/observers/latency.ts";
import { refusalLine } from "../../src/threads/turn-end.ts";
import { tmp, finish } from "../check-light.ts";

let clock = 0;
type Step = [at: string, run: (s: Stress) => void];
/** Plays failures at their times, checking once a minute for the hour after each; returns when it woke and for what. */
function replay(steps: Step[], options: { may?: () => boolean; file?: string } = {}): { at: string; wake: StressWake }[] {
  const woke: { at: string; wake: StressWake }[] = [];
  const kept = { ...(options.file === undefined ? {} : { file: options.file }) };
  const make = () => new Stress({ kept: new KeptMap<StressEntry>("stress", kept), wakes: new KeptMap<number[]>("stress-wakes", kept), now: () => clock, may: options.may ?? (() => true), wake: (wake) => woke.push({ at: new Date(clock).toISOString().slice(5, 16), wake }), log: () => {} });
  let s = make();
  const sorted = [...steps].sort((a, b) => Date.parse(a[0]) - Date.parse(b[0]));
  sorted.forEach(([at, run], i) => {
    clock = Date.parse(at);
    if (options.file !== undefined) s = make(); // a restart between any two failures
    run(s);
    const next = sorted[i + 1];
    const until = Math.min(clock + 3_600_000, next === undefined ? Infinity : Date.parse(next[0]));
    for (clock += 60_000; clock < until; clock += 60_000) s.check();
  });
  return woke;
}
const line = (at: string, text: string): Step => [at, (s) => s.line(text)];
const gate = (at: string, threadId: string, check: string, message: string, stage = "check"): Step => [at, (s) => s.deployFailed({ stage, threadId, reason: `check (node scripts/check.ts) exited 1: \ncheck: ${check} failed (exit 1)\nnode:internal/modules/run_main:107\n\nAssertionError [ERR_ASSERTION]: ${message}\n    at until (file:///x/scripts/checks/fixture.ts:42:39)` })];

let passed = false;
try {
  // One day of the process log (2026-12-24 09:27Z on), every failure line of it. Regression caught: the refused model went
  // unseen for five hours, because the fallback finished the work.
  const refused = "MODEL_DOWNGRADE_REJECTED Native response failed verification";
  const refusal = (min: string, id: string, type: string): Step[] => [
    line(`2026-12-25T${min}:54Z`, `gemini-app: provider call failed, falling back: ${refused}`),
    line(`2026-12-25T${min}:58Z`, `event ${id}-0000-4000-8000-000000000000 (${type}) failed: Error: Gemini app 502: ${refused}`),
    line(`2026-12-25T${min}:58Z`, "    at limitError (file:///x/gemini-app-backend.ts:1:1)"),
    line(`2026-12-25T${min}:58Z`, `turn of ${id} kept failing transiently (Gemini app 502: ${refused}); moved to opus, resume scheduled now (${id})`),
  ];
  const limit = "failed: Error: agent run failed (success): You've hit your weekly limit · resets Dec 28 at 7pm (Asia/Seoul)";
  const day: Step[] = [
    line("2026-12-24T09:27:43Z", 'telegram: answerCallbackQuery failed: telegram answerCallbackQuery -> 400 Bad Request: {"ok":false}'),
    ...["2026-12-24T13:46:46Z", "2026-12-25T03:46:36Z", "2026-12-25T06:30:25Z", "2026-12-25T08:00:27Z"].map((at) => line(at, "watch https://a.example/feed: fetch failed")),
    ...["2026-12-24T18:40:09Z", "2026-12-24T18:41:04Z", "2026-12-24T18:46:33Z"].map((at) => line(at, "watch https://b.example/: fetch failed")),
    ...["36:147", "36:198", "38:696"].map((s, i) => line(`2026-12-24T16:18:${s.replace(":", ".")}Z`, `Defuddle Error in async extraction: Error: Failed to fetch c.example: ${i === 2 ? 429 : 404}`)),
    line("2026-12-25T01:13:00Z", 'telegram: telegram getUpdates -> 502 Bad Gateway: {"ok":false,"error_code":502}'),
    line("2026-12-25T04:30:00Z", "relay: disconnected"),
    ...refusal("05:54", "aaaaaaaa", "watch.changed"),
    ...refusal("06:04", "bbbbbbbb", "drive.boundary"),
    ...["06:59:12", "07:00:00", "07:00:11", "07:00:49"].map((t, i) => line(`2026-12-25T${t}Z`, `event ${"cccccccc"}-0000-4000-8000-00000000000${i} (code.done) ${limit}`)),
    line("2026-12-25T07:01:02Z", "front for dddddddd-0000-4000-8000-000000000000 failed; forwarded: front failed (success)"),
  ];
  {
    const woke = replay(day);
    assert.deepEqual(woke.map((w) => w.at), ["12-25T06:05"], "wakes once, at the second refusal; limits, feeds and one-off errors wake nothing");
    const failures = woke[0]?.wake.failures ?? [];
    assert.equal(failures.length, 3, "the lines of one failure come in one wake");
    assert.ok(failures.every((f) => f.what.includes("MODEL_DOWNGRADE_REJECTED")));
    assert.deepEqual(failures.find((f) => f.what.startsWith("turn of"))?.threads, ["aaaaaaaa", "bbbbbbbb"]);
  }
  // A failure that loses nothing wakes too when it goes on for good (the log had one 204 times), then backs off: 1, 2, 4 days.
  {
    const steps: Step[] = [];
    for (let h = 0; h < 24 * 10; h++) steps.push(line(new Date(Date.parse("2026-12-01T00:00:00Z") + h * 3_600_000).toISOString(), "mcp server x: cannot list tools: no x credentials: log in from the control panel"));
    assert.deepEqual(replay(steps).map((w) => w.at.slice(0, 5)), ["12-01", "12-02", "12-04", "12-08"]);
  }
  // Regression caught: threads that went to sleep until a deploy's result counted as failures, for naming deploy.failed.
  {
    const asleep = ["10:30", "11:18", "11:24", "11:40", "12:05"].map((t, i) => line(`2026-12-26T${t}:00Z`, `thread ${"abcde"[i]}0000000: handed off, asleep until self_deploy 72dcad5d (deploy.reviewed, deploy.succeeded, deploy.failed)`));
    assert.deepEqual(replay(asleep), []);
  }

  // Regression caught: the log line of a request the model's safeguards refused was worded so that no refusal ever counted. One
  // that ended the turn wakes on the second thread, one another model answered on the fourth.
  {
    const refusals = (subtype: string) => ["10:00", "10:30", "11:00", "11:30"].map((t, i) => line(`2026-12-26T${t}:00Z`, refusalLine(`${"abcd"[i]}0000000`, { type: "system", subtype, original_model: "claude-a-5-6", fallback_model: "claude-a-5-5", api_refusal_category: "bio" }) ?? ""));
    assert.deepEqual(replay(refusals("model_refusal_no_fallback")).map((w) => w.at), ["12-26T10:31"]);
    assert.deepEqual(replay(refusals("model_refusal_fallback")).map((w) => w.at), ["12-26T11:31"]);
  }

  // Three weeks of deploys the gate stopped. Regression caught: one flaky wait hit a different check and thread each time, so three
  // threads each noted it and each waited for "once more"; it was fixed on 12-21.
  const gates: Step[] = [
    gate("2026-12-07T02:11:00Z", "t01", "a.ts", "Expected values to be strictly deep-equal:"),
    gate("2026-12-07T03:26:00Z", "t02", "b.ts", "Expected values to be strictly equal:"),
    gate("2026-12-07T04:23:00Z", "t03", "c.ts", "timed out waiting for plugin to load"),
    gate("2026-12-07T07:34:00Z", "t04", "plugins.ts", "timed out waiting for lifecycle reload"),
    gate("2026-12-11T07:00:00Z", "t05", "plugins.ts", "timed out waiting for lifecycle reload"),
    ...["22", "25", "26"].map((m, i) => gate(`2026-12-17T08:${m}:00Z`, "t06", "config.ts", `config/agent-thread.md is 337${i}8 chars, over its budget 33644: delete or merge a rule`)),
    ...["02:38", "02:40", "02:48", "02:53"].map((t) => gate(`2026-12-18T${t}:30Z`, "t07", "x", "conflicts with the queue tip", "stale-base")),
    gate("2026-12-18T02:38:00Z", "t07", "relay.ts", "timed out waiting for plugin to load"),
    gate("2026-12-18T07:16:00Z", "t08", "relay.ts", "timed out waiting for plugin to load"),
    gate("2026-12-20T06:32:00Z", "t09", "usage.ts", "timed out waiting for plugin to load"),
    gate("2026-12-21T02:10:00Z", "t10", "panel-http.ts", "timed out waiting for plugin to load"),
    gate("2026-12-24T00:13:00Z", "t11", "plugins.ts", "timed out waiting for rule hot reload"),
  ];
  {
    const woke = replay(gates);
    assert.deepEqual(woke.map((w) => w.at), ["12-18T07:17", "12-21T02:11"], "at the second thread it blocks, and again when it was not fixed");
    assert.deepEqual(woke[0]?.wake.failures.map((f) => f.what), ["deploy check: timed out waiting for plugin to load"]);
    assert.equal(woke[1]?.wake.failures[0]?.wokenBefore?.length, 1);
  }

  // Held back (quiet hours), a crossed limit is kept through restarts and raised once it may, though the level has faded.
  {
    let may = false;
    const steps = [...refusal("05:54", "aaaaaaaa", "watch.changed"), ...refusal("06:04", "bbbbbbbb", "drive.boundary"), ["2026-12-26T20:00:00Z", () => { may = true; }] as Step];
    assert.deepEqual(replay(steps, { may: () => may, file: join(tmp, "stress", "state.db") }).map((w) => w.at), ["12-26T20:01"]);
  }

  // Whatever breaks, wakes are an hour apart and at most three a day.
  {
    const steps: Step[] = [];
    for (let i = 0; i < 12; i++) for (const m of ["00", "10"]) steps.push(line(`2026-12-01T${String(i).padStart(2, "0")}:${m}:00Z`, `turn of ${"abcdefabcdef"[i]}${m}aaaaa kept failing transiently (${"kind".repeat(i + 1)})`));
    assert.equal(replay(steps).length, 3);
  }

  // A state database that fails logs a failure itself: it must not come back in as another one.
  {
    let calls = 0;
    const kept = new KeptMap<StressEntry>("stress");
    const s: Stress = new Stress({ kept, wakes: new KeptMap("w"), may: () => true, wake: () => {}, now: () => clock, log: () => {} });
    kept.set = () => { calls++; s.line("kept stress write failed: locked"); return kept; };
    s.line("something failed");
    assert.equal(calls, 1);
  }
  assert.equal(stressSignature("turn of badacced gone at 12:30 in /Users/x/y.ts"), "turn of <id> gone at N:N in <path>");

  // Regression caught: the panel took seconds to answer and only the user noticed.
  {
    const told: { kind: string; text: string }[] = [];
    let now = 0;
    const use = { cpu: 0.21, active: 0.9, load: 31.25, cores: 10 };
    const l = new Latency({ slow: (kind, text) => told.push({ kind, text }), now: () => now });
    const answers = (n: number, path: string, ms: number) => { for (let i = 0; i < n; i++) l.answered(path, ms); };
    answers(200, "/api/sidebar", 30);
    answers(2, "/api/threads/abc/view", 1700); // 2 of 202: just inside the slowest hundredth
    answers(50, "/api/inbox/mail", 9000); // another's slowness
    l.check(100, use);
    assert.equal(told.length, 0, "one in a hundred may be slow");
    answers(1, "/api/threads/abc/view", 1700);
    l.check(100, use);
    assert.match(told.map((t) => t.text).join(), /^panel answers p99 1700ms of 203 .*slowest: \/api\/threads\/abc\/view 1700ms/);
    l.check(100, use);
    answers(60, "/api/work", 3000);
    now += 3_600_000;
    l.check(700, use);
    assert.deepEqual(told.map((t) => t.kind), ["answers", "held"], "told once, and an hour later the answers no longer count");
    // Regression caught: a held thread was reported without a word on whether rhobot computed or only waited for a processor.
    assert.match(told[1]?.text ?? "", /held 700ms .*busy 90% .*on a processor 21% .*machine load 31\.3 on 10 cores/);
    // One report wakes a turn, and the next only a day later.
    const slow = (at: string): Step => [at, (s) => s.slow("answers", "panel answers p99 1700ms of 203")];
    assert.deepEqual(replay([slow("2026-12-27T01:00:00Z"), slow("2026-12-27T03:00:00Z"), slow("2026-12-28T04:00:00Z")]).map((w) => w.at), ["12-27T01:01", "12-28T04:01"]);
  }

  // The process log hands over each whole line without its stamp, and writes it as before.
  {
    const streams = [process.stdout, process.stderr];
    const own = streams.map((stream) => stream.write);
    const out: string[] = [];
    const lines: string[] = [];
    try {
      for (const stream of streams) stream.write = ((chunk: string) => { out.push(chunk); return true; }) as typeof stream.write;
      stampOutput(() => new Date(0), (text) => lines.push(text));
      process.stderr.write("a failed\n    at b\n");
      process.stderr.write("par");
      process.stderr.write("tial\n");
      process.stderr.write("2026-01-01T00:00:00Z stamped\n");
    } finally {
      streams.forEach((stream, i) => { stream.write = own[i] as typeof stream.write; });
    }
    assert.deepEqual(lines, ["a failed", "    at b", "partial", "stamped"]);
    assert.equal(out[0], "1970-01-01T00:00:00.000Z a failed\n1970-01-01T00:00:00.000Z     at b\n");
  }

  // Regression caught: until was dropped without a word, so asking for yesterday evening gave the latest lines instead.
  {
    const file = join(tmp, "process.log");
    writeFileSync(file, "2026-01-01T10:00:00Z a\n2026-01-01T11:00:00Z b\n    at c\n2026-01-01T12:00:00Z d\n");
    assert.equal(tailLog(file, { lines: 9, until: "2026-01-01T20:30:00+09:00" }), "2026-01-01T10:00:00Z a\n2026-01-01T11:00:00Z b\n    at c");
    assert.equal(tailLog(file, { lines: 9, since: "2026-01-01T10:30:00Z", until: "2026-01-01T11:00:00Z" }), "2026-01-01T11:00:00Z b\n    at c");
    assert.throws(() => tailLog(file, { lines: 9, since: "어제" }), /ISO times/);
  }

  passed = true;
} finally {
  await finish(passed);
}
