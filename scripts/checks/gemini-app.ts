// Checks: what a Gemini app turn is sent. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentTools } from "../../src/threads/agent-thread.ts";
import { continuationDelta, geminiAppBackend, shrinkOld, trim as trimTranscript, type Message } from "../../src/threads/gemini-app-backend.ts";
import type { ToolDeps } from "../../src/threads/tools.ts";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
    // Earlier turns' tool results go out cut short; the current turn's stay whole.
    const big = "x".repeat(5000);
    const sent = shrinkOld([
      { role: "user", content: "a" }, { role: "tool", tool_call_id: "1", content: big },
      { role: "user", content: "b" }, { role: "tool", tool_call_id: "2", content: big },
    ]);
    assert.ok(sent[1]!.content!.length < 2000);
    assert.equal(sent[3]!.content, big);
    // Regression caught: a Gemini turn is never told today's date, so it searches and answers as of its training data.
    {
      const bodies: { messages: Message[] }[] = [];
      const gemini = geminiAppBackend({
        sessionsDir: join(tmp, "gemini-now"), systemPromptFile: fileURLToPath(new URL("../../config/agent-thread.md", import.meta.url)), deps: {} as ToolDeps, catalog: () => [],
        fetch: async () => (async (_url: unknown, init?: RequestInit) => {
          bodies.push(JSON.parse(String(init?.body)) as { messages: Message[] });
          return new Response(JSON.stringify({ choices: [{ message: { content: "" } }] }));
        }) as typeof fetch,
      });
      await gemini.run({ threadId: "t", prompt: "[event e1] x", tools: {} as AgentTools });
      assert.match(String(bodies[0]?.messages.at(-1)?.content), /^\[현재 시각 \d{4}-\d\d-\d\d \d\d:\d\d KST\]\n\[event e1\] x$/);
    }
    // A continued conversation gets only what followed its handle, and only while the prompt and tools are the same.
    const conv: Message[] = [{ role: "user", content: "a" }, { role: "assistant", content: null, tool_calls: [] }, { role: "tool", tool_call_id: "1", content: "r" }];
    assert.deepEqual(continuationDelta(conv, { upto: 2, key: "k" }, "k"), [conv[2]]);
    assert.equal(continuationDelta(conv, { upto: 2, key: "k" }, "other"), undefined);
    assert.equal(continuationDelta(conv, { upto: 1, key: "k" }, "k"), undefined);
    assert.equal(continuationDelta(conv, { upto: 3, key: "k" }, "k"), undefined);
    assert.equal(continuationDelta(conv, undefined, "k"), undefined);
    // Trimming drops whole earlier turns, but never cuts into one turn longer than the budget (an orphan tool result is a hard 400).
    const huge = "y".repeat(150_000);
    const longTurn: Message[] = [{ role: "user", content: "old" }, { role: "assistant", content: "ok" }, { role: "user", content: "now" }];
    for (let i = 0; i < 4; i++) longTurn.push({ role: "assistant", content: null, tool_calls: [{ id: `c${i}`, type: "function", function: { name: "t", arguments: "{}" } }] }, { role: "tool", tool_call_id: `c${i}`, content: huge });
    const kept = trimTranscript(longTurn);
    assert.equal(kept[0]!.role, "user");
    assert.equal(kept[0]!.content, "now");
    assert.equal(kept.length, longTurn.length - 2);
  passed = true;
} finally {
  await finish(passed);
}
