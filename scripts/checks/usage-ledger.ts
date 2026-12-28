// Checks: what runs cost, and what their calls tell of speed and thinking. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finish } from "../check-light.ts";

let passed = false;
try {
    // Usage ledger: SDK result → stats, summary by kind/model/day and the cache hit rate
    {
      const { statsOf, UsageLedger } = await import("../../src/observers/usage-ledger.ts");
      const stats = statsOf({ total_cost_usd: 0.5, duration_ms: 1000, num_turns: 3, modelUsage: { "claude-x": { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 30, cacheCreationInputTokens: 0, costUSD: 0.5 } } });
      assert.equal(stats?.models["claude-x"]?.cacheRead, 30);
      assert.equal(statsOf({ type: "result" }), undefined);
      const dir = await mkdtemp(join(tmpdir(), "rhobot-usage-"));
      const ledger = new UsageLedger(join(dir, "u.jsonl"));
      ledger.record({ kind: "agent", threadId: "t1", eventType: "telegram.message", ...(stats as NonNullable<typeof stats>) });
      ledger.record({ kind: "classifier", threadId: "t1", ...(stats as NonNullable<typeof stats>) });
      ledger.record({ kind: "agent", at: "2020-01-01T00:00:00.000Z", ...(stats as NonNullable<typeof stats>) });
      const sum = ledger.summary(7);
      assert.equal(sum.total.runs, 2);
      assert.equal(sum.total.costUsd, 1);
      assert.equal(sum.total.cacheHitRate, 0.75);
      assert.equal(sum.byKind["classifier"]?.runs, 1);
      assert.equal(sum.byEventType["telegram.message"]?.runs, 1);
      // Regression caught: a resumed or forked session reports its running total, and the ledger added every total up as new spend
      {
        const t0 = Date.now() - 3_600_000;
        const run = (min: number, costUsd: number, eventType: string, session?: { id: string; from?: string }) => ({ kind: "agent" as const, at: new Date(t0 + min * 60_000).toISOString(), threadId: "t9", eventType, costUsd, durationMs: 30_000, numTurns: 1, models: { "claude-x": { input: 0, output: costUsd * 100, cacheRead: 0, cacheCreation: 0, costUsd } }, ...(session === undefined ? {} : { session }) });
        for (const [name, s] of [["with sessions", true], ["rows from before the session field", false]] as const) {
          const file = new UsageLedger(join(dir, `cum-${s}.jsonl`));
          const row = (min: number, cost: number, type: string, session: { id: string; from?: string }) => file.record(run(min, cost, type, s ? session : undefined));
          row(1, 4, "first", { id: "a" });
          row(2, 5, "second", { id: "a", from: "a" });
          row(3, 7, "task:second", { id: "f", from: "a" }); // a fork carries its parent's total on
          row(4, 6, "third", { id: "a", from: "a" }); // the fork's spend is not the parent's
          row(5, 3, "after-handoff", { id: "b" }); // a new session counts from zero
          const by = file.summary(7);
          assert.deepEqual(Object.fromEntries(Object.entries(by.byEventType).map(([k, b]) => [k, b.costUsd])), { first: 4, second: 1, "task:second": 2, third: 1, "after-handoff": 3 }, name);
          assert.equal(by.total.output, 1100, name);
        }
      }
      await rm(dir, { recursive: true, force: true });
    }
    // Regression caught: a handoff's new session was compared with the thread's old one, so its cold start was blamed on a prompt change, the TTL or nothing
    {
      const { cacheMisses } = await import("../../src/observers/usage-ledger.ts");
      const t0 = Date.parse("2026-06-20T00:00:00Z");
      const run = (min: number, promptHash: string, read: number, session?: { id: string; from?: string }) => ({ at: new Date(t0 + min * 60_000).toISOString(), kind: "agent" as const, threadId: "t1", agent: "a", costUsd: 0, durationMs: 0, numTurns: 1, models: {}, cache: { read, creation: 50, promptHash }, ...(session === undefined ? {} : { session }) });
      const causes = (...rows: ReturnType<typeof run>[]) => cacheMisses(rows).recentMisses.map((m) => m.cause);
      const first = run(0, "p1", 100, { id: "a" });
      assert.deepEqual(causes(first, run(1, "p2", 0, { id: "b" })), ["new-session"], "a handoff onto a newer prompt");
      assert.deepEqual(causes(first, run(60, "p1", 0, { id: "b" })), ["new-session"], "a handoff after a pause");
      assert.deepEqual(causes(first, run(1, "p1", 0, { id: "b" })), ["new-session-warm"], "a handoff onto the same, still warm prompt");
      assert.deepEqual(causes(first, run(1, "p2", 0, { id: "a", from: "a" })), ["prompt-changed"]);
      assert.deepEqual(causes(first, run(60, "p1", 0, { id: "a", from: "a" })), ["ttl"]);
      assert.deepEqual(causes(first, run(1, "p2", 100, { id: "b" }), run(2, "p1", 0, { id: "f", from: "a" })), ["unknown"], "a fork compares with the session it came from, not the thread's latest");
      assert.deepEqual(causes(run(0, "p1", 100), run(1, "p2", 0)), ["prompt-changed"], "rows from before the session field");
      const starts = cacheMisses([first, run(1, "p1", 0, { id: "b" }), run(2, "p1", 100, { id: "b", from: "b" })]).sessionStarts;
      assert.deepEqual([starts.runs, starts.hits, starts.recent.map((s) => s.read)], [2, 1, [100, 0]], "session starts count with their hits, a resumed run does not");
      const { firstCallOf } = await import("../../src/observers/usage-ledger.ts");
      assert.equal(firstCallOf({ cache_creation_input_tokens: 9, cache_creation: { ephemeral_1h_input_tokens: 7 } }, "p")?.creation1h, 7);
    }
    // Request dumps: a session's first request is paired with its response through the id the next request names
    {
      const { summarizeCapture } = await import("../../src/observers/capture.ts");
      const dir = await mkdtemp(join(tmpdir(), "rhobot-capture-"));
      const dump = async (name: string, at: number, body: unknown) => {
        await writeFile(join(dir, name), JSON.stringify(body));
        await utimes(join(dir, name), at, at);
      };
      const request = (session: string, count: number, previous: string | null, tool = "x") => ({ model: "m", metadata: { user_id: JSON.stringify({ session_id: session }) }, tools: [{ name: "T", description: tool }], system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }], messages: Array(count).fill({ role: "user", content: "hi" }), diagnostics: { previous_message_id: previous } });
      const response = (id: string, read: number, creation: number) => ({ id, usage: { cache_read_input_tokens: read, cache_creation_input_tokens: creation } });
      await dump("1.request.json", 1, request("a", 1, null));
      await dump("r1.response.json", 2, response("msg_1", 0, 50));
      await dump("2.request.json", 3, request("a", 3, "msg_1"));
      await dump("3.request.json", 4, request("b", 1, null, "y"));
      await dump("r3.response.json", 5, response("msg_3", 40, 10));
      await dump("4.request.json", 6, request("b", 3, "msg_3", "y"));
      const got = summarizeCapture(dir) as { matched: number; toolSets: Record<string, string[]>; rows: { session: string; read?: number; first: boolean }[] };
      assert.deepEqual(got.rows.map((r) => [r.session, r.first, r.read]), [["a", true, 0], ["b", true, 40]]);
      assert.equal(Object.values(got.toolSets)[1]?.length, 2, "the second tool list shows only what differs");
      await rm(dir, { recursive: true, force: true });
    }
    // Juice: content blocks of one call fold by id; a halved thinking budget at the same effort is flagged as a shift
    {
      const { CallSampler, juice } = await import("../../src/observers/usage-ledger.ts");
      const s = new CallSampler();
      s.add({ id: "m1", model: "claude-x", usage: { output_tokens: 40 }, content: [{ type: "thinking", thinking: "abcd" }] });
      s.add({ id: "m1", model: "claude-x", usage: { output_tokens: 40 }, content: [{ type: "text", text: "hello" }] });
      assert.deepEqual(s.samples(), [{ model: "claude-x", out: 40, think: 4, vis: 5 }]);
      const now = Date.parse("2026-06-20T00:00:00Z");
      const row = (daysAgo: number, out: number) => ({ at: new Date(now - daysAgo * 86_400_000).toISOString(), kind: "agent" as const, costUsd: 0, durationMs: 0, numTurns: 1, models: {}, effort: "medium", calls: [...Array(25)].map(() => ({ model: "claude-x", out, think: 10, vis: 100 })) });
      const j = juice([row(10, 530), row(1, 330)], now)["claude-x medium"];
      assert.deepEqual(j?.thinkTokensPerCall, { recent: 300, baseline: 500 });
      assert.equal(j?.shifted, true);
      assert.equal(juice([row(10, 530), row(1, 520)], now)["claude-x medium"]?.shifted, undefined);
      // A tiny estimate falling to 0 while the output stays put is calibration noise, not a changed budget
      const wrote = (daysAgo: number, vis: number) => ({ ...row(daysAgo, 545), calls: row(daysAgo, 545).calls.map((c) => ({ ...c, vis })) });
      const gone = juice([wrote(10, 1666), wrote(1, 1816)], now)["claude-x medium"];
      assert.deepEqual([gone?.thinkTokensPerCall, gone?.outTokensPerCall], [{ recent: 0, baseline: 45 }, { recent: 545, baseline: 545 }]);
      assert.equal(gone?.shifted, undefined, "a small thinking estimate going to 0 at the same output is not a shift");
      // Hidden thinking (no thinking text on any call): the per-character calibration absorbs it, the estimate is 0 in both windows, yet output halved
      const hidden = (daysAgo: number, out: number, vis: number) => ({ ...row(daysAgo, 0), calls: [...Array(25)].map(() => ({ model: "claude-x", out, think: 0, vis })) });
      const h = juice([hidden(10, 300, 100), hidden(1, 150, 50)], now)["claude-x medium"];
      assert.deepEqual(h?.thinkTokensPerCall, { recent: 0, baseline: 0 });
      assert.equal(h?.shifted, true, "a halved output per call at the same effort is a shift even when thinking is hidden");
      // Streamed block usage is a tiny early count (8 tokens either way); the run's total output per call is what halved
      const streamed = (daysAgo: number, total: number) => ({ ...hidden(daysAgo, 8, 50), models: { "claude-x": { input: 0, output: total, cacheRead: 0, cacheCreation: 0, costUsd: 0 } } });
      const st = juice([streamed(10, 25 * 400), streamed(1, 25 * 200)], now)["claude-x medium"];
      assert.deepEqual(st?.outTokensPerCall, { recent: 200, baseline: 400 }, "output per call comes from the run total, not the streamed block usage");
      assert.equal(st?.shifted, true);
      // Speed: stream events time a call from the request (run start or tool results) to the first delta, and its output over the streaming time
      {
        const { speed } = await import("../../src/observers/usage-ledger.ts");
        const t = new CallSampler(1000);
        t.sent(2000);
        t.stream({ type: "message_start", message: { id: "m2", model: "claude-x" } }, 2100);
        t.stream({ type: "content_block_delta" }, 2800);
        t.stream({ type: "content_block_delta" }, 3000);
        t.stream({ type: "message_delta", usage: { output_tokens: 100 } }, 4700);
        t.stream({ type: "message_stop" }, 4800);
        t.add({ id: "m2", model: "claude-x", usage: { output_tokens: 3 }, content: [{ type: "text", text: "hi" }] });
        assert.deepEqual(t.samples(), [{ model: "claude-x", out: 100, think: 0, vis: 2, ttftMs: 800, tps: 50 }]);
        const sp = speed([{ ...row(1, 0), calls: t.samples() }], now)["claude-x"];
        assert.deepEqual(sp, { calls: 1, ttftMs: { p50: 800, p90: 800 }, tps: { p50: 50 } });
      }
    }
  passed = true;
} finally {
  await finish(passed);
}
