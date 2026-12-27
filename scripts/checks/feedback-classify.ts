// Checks: the feedback classifier. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finish } from "../check-light.ts";

let passed = false;
try {
    // Feedback classifier: invalid answers dropped; worded replies become outcomes once (stop needs more confidence); rows of other kinds in an old log are skipped
    {
      const { FeedbackClassifier, parseBatchAnswers, jevBatch } = await import("../../src/feedback/classify.ts");
      const qs: { id: string; instructions: string; criteria: Record<string, string> }[] = [{ id: "q1", instructions: "", criteria: { a: "", b: "" } }, { id: "q2", instructions: "", criteria: { a: "" } }];
      assert.deepEqual(parseBatchAnswers({ q1: { type: "choice", choice: "b", confidence: 0.9 }, q2: "zzz" }, qs), { q1: { choice: "b", confidence: 0.9 } });
      let sent: Record<string, unknown> = {};
      const jev = jevBatch({ baseUrl: "https://x/", apiKey: "k", model: "m", fetch: (async (_url: string, init: { body: string }) => { sent = JSON.parse(init.body); return new Response(JSON.stringify({ answers: { q1: { type: "choice", choice: "a" } } })); }) as unknown as typeof fetch });
      assert.deepEqual(await jev({ s: 1 }, qs), { q1: { choice: "a" } });
      assert.deepEqual(Object.keys(sent["questions"] as object), ["q1", "q2"]);
      const dir = await mkdtemp(join(tmpdir(), "rhobot-fbc-"));
      const old = new Date(Date.now() - 3_600_000).toISOString();
      await writeFile(join(dir, "log.jsonl"), `${JSON.stringify({ kind: "annotation", at: old, eventId: "m1", threadId: "t1", intent: "correct" })}\n`);
      const initiatives = [
        { id: "i1", threadId: "t1", category: "c", mode: "suggest" as const, what: "w", why: "y", at: Date.now() - 3_600_000 },
        { id: "i2", threadId: "t1", category: "c", mode: "suggest" as const, what: "w", why: "y", at: Date.now() - 3_600_000 },
      ];
      const entries = [
        { at: old, threadId: "t1", direction: "in" as const, type: "telegram.message", eventId: "m1", text: "그거 해줘" },
        { at: new Date().toISOString(), threadId: "t1", direction: "out" as const, type: "message", eventId: "m1.0", text: "했어" },
      ];
      const recorded: string[] = [];
      let calls = 0;
      const fbc = () => new FeedbackClassifier({
        classify: async (_state, questions) => {
          calls++;
          const out: Record<string, { choice: string; confidence?: number }> = {};
          for (const q of questions) out[q.id] = q.id === "i_i1" ? { choice: "accepted", confidence: 0.9 } : q.id === "i_i2" ? { choice: "stop", confidence: 0.8 } : { choice: Object.keys(q.criteria)[0] as string };
          return out;
        },
        unanswered: () => initiatives,
        record: (id, outcome) => recorded.push(`${id}:${outcome}`),
        transcript: { search: (q) => (q.around !== undefined ? entries : [...entries].reverse()) },
        logFile: join(dir, "log.jsonl"),
      });
      assert.equal(await fbc().run(), 2);
      assert.deepEqual(recorded, ["i1:accepted"]);
      assert.equal(await fbc().run(), 0);
      assert.equal(calls, 1);
      const { summarizeClassified } = await import("../../src/feedback/classify.ts");
      const s = summarizeClassified(join(dir, "log.jsonl"), 0);
      assert.deepEqual([s.initiatives.total, s.initiatives.applied], [2, 1]);
      await rm(dir, { recursive: true, force: true });
    }
  passed = true;
} finally {
  await finish(passed);
}
