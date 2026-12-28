// Checks: the conversation archive. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { eventText } from "../../src/memory/event-text.ts";
import { Transcript } from "../../src/memory/transcript.ts";
import type { Event } from "../../src/orchestrator/event.ts";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  {
    // eventText: Telegram stickers, files and replies, batches, and plain JSON.
    assert.equal(eventText({ type: "telegram.message", payload: { text: "", sticker: { emoji: "👍" } } }), "[스티커 👍]");
    assert.equal(eventText({ type: "telegram.message", payload: { text: "이거", file: { fileName: "a.png" }, replyTo: { text: "원래 말" } } }), "(답장 대상: 원래 말) [파일 a.png] 이거");
    assert.equal(eventText({ type: "batch", payload: { events: [{ type: "a", payload: { text: "x" } }, { type: "b", payload: { n: 1 } }] } }), "[a] x\n[b] {\"n\":1}");
    // Regression caught: bounds were compared as letters, so a +09:00 bound was off by nine hours without an error.
    const tz = new Transcript(join(tmp, "tz-transcripts"));
    tz.record("tz", "in", { id: "z1", type: "stdin", source: "t", payload: "자정", createdAt: "2026-01-01T00:00:00.000Z" } as unknown as Event);
    const within = (bounds: { since?: string; until?: string }) => tz.search({ threadId: "tz", ...bounds }).length;
    assert.deepEqual([within({ since: "2026-01-01T08:59:00+09:00" }), within({ since: "2026-01-01T09:01:00+09:00" })], [1, 0]);
    assert.deepEqual([within({ until: "2026-01-01T09:01:00+09:00" }), within({ until: "2026-01-01T08:59:00+09:00" })], [1, 0]);
    assert.throws(() => within({ since: "어제" }), /ISO times/);
    // Regression caught: a long background result was cut at 4000 characters when archived, so a handoff lost the rest of it.
    const long = `${"가".repeat(10_000)}끝`;
    for (const id of ["l1", "l2"]) tz.record("long", "in", { id, type: "task.done", source: "t", payload: { text: long }, createdAt: "2026-01-01T00:00:00.000Z" } as unknown as Event);
    assert.deepEqual(tz.search({ around: "l1", radius: 1 }).map((e) => e.text.length), [long.length, 4001]);
    // Regression caught: latency only timed the first reply (often an acknowledgement), so how long a task took to finish was not recorded.
    const lat = new Transcript(join(tmp, "latency-transcripts"));
    const at = (s: number) => new Date(Date.UTC(2030, 0, 1, 0, 0, s)).toISOString();
    const ev = (id: string, type: string, s: number) => ({ id, type, source: "t", payload: { text: id }, createdAt: at(s) }) as unknown as Event;
    lat.record("lt", "in", ev("u1", "telegram.message", 0));
    lat.record("lt", "out", ev("a1", "message", 10)); // acknowledgement
    lat.record("lt", "out", ev("a2", "message", 100)); // the result
    lat.record("lt", "in", ev("u2", "telegram.message", 200));
    lat.record("lt", "out", ev("a3", "message", 230));
    const latency = lat.latency(at(0)) as { replySec: { n: number; max?: number }; doneSec: { n: number; max?: number; p50?: number } };
    assert.deepEqual([latency.replySec.n, latency.replySec.max], [2, 30]);
    assert.deepEqual([latency.doneSec.n, latency.doneSec.max], [2, 100]);
    // Regression caught: Slack messages were not user messages to latency, so the Slack bot's speed was never measured.
    lat.record("ls", "in", ev("s1", "slack.message", 300));
    lat.record("ls", "out", ev("s2", "message", 305));
    const bySlack = (lat.latency(at(0)) as { byChannel: Record<string, { replySec: { n: number; max?: number } }> }).byChannel;
    assert.deepEqual([bySlack["slack"]?.replySec.n, bySlack["slack"]?.replySec.max, bySlack["telegram"]?.replySec.n], [1, 5, 2]);
    // Regression caught: a file answer was not a reply and a progress draft was, so the slowest list named answers that were not slow.
    const kinds = new Transcript(join(tmp, "latency-kinds"));
    kinds.record("file", "in", ev("f1", "telegram.message", 0));
    kinds.record("file", "out", ev("f2", "file", 45));
    kinds.record("file", "out", ev("f3", "message", 6000));
    kinds.record("draft", "in", ev("p1", "telegram.message", 0));
    kinds.record("draft", "out", { ...ev("p2", "message", 3), payload: { text: "⏳", progress: {} } } as unknown as Event);
    kinds.record("draft", "out", ev("p3", "message", 20));
    const byKind = kinds.latency(at(0)) as { slowest: { threadId: string; replySec: number }[] };
    assert.deepEqual(byKind.slowest.map((s) => [s.threadId, s.replySec]), [["file", 45], ["draft", 20]]);
    // Regression caught: a message copied into another thread counted there too, as answered hours later by whatever that thread said next.
    const copy = new Transcript(join(tmp, "latency-copies"));
    copy.record("src", "in", ev("c1", "webchat.message", 0));
    copy.record("src", "out", ev("c2", "message", 19));
    copy.record("dst", "in", ev("c1", "webchat.message", 0), "src");
    copy.record("dst", "out", ev("c3", "message", 21_000));
    const once = copy.latency(at(0)) as { userMessages: number; slowest: { threadId: string; replySec: number }[] };
    assert.deepEqual([once.userMessages, once.slowest.map((s) => [s.threadId, s.replySec])], [1, [["src", 19]]]);
  }
  passed = true;
} finally {
  await finish(passed);
}
