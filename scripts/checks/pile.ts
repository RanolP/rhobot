// Checks: messages piling up in the user's chat from threads they did not wake. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Transcript } from "../../src/memory/transcript.ts";
import type { Event } from "../../src/orchestrator/event.ts";
import { createAgentThread } from "../../src/threads/agent-thread.ts";
import { geminiAppBackend } from "../../src/threads/gemini-app-backend.ts";
import { def, STR } from "../../src/threads/tool-def.ts";
import type { ToolDeps } from "../../src/threads/tools.ts";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  // s2b. Regression caught: threads the user did not wake pile messages into their chat without seeing each other's; or the
  // pile holds back an answer to the user, holds a message twice in one turn, or outlives the user's next word; or an
  // answer given in the panel hides the pile, or a question already in the chat is missing from it and gets asked again.
  {
    const transcript = new Transcript(join(tmp, "pile"));
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
    const event = (id: string, type: string, minutesAgo: number, payload: unknown): Event => ({ id, type, source: "check", payload, createdAt: at(minutesAgo) });
    transcript.record("other", "in", event("u1", "telegram.message", 30, { text: "hi" }));
    transcript.record("other", "out", event("o1", "message", 20, { text: "deployed" }));
    transcript.receipt("other", "o1", [7]);
    transcript.record("panel", "out", event("o2", "message", 19, { text: "panel only" }));
    transcript.record("other", "out", event("o3", "message", 18, { text: "approve it?", request: { id: "q1", kind: "decision", options: ["deploy"] } }));
    transcript.receipt("other", "o3", [8]);
    transcript.record("panel", "in", event("u0", "user.decision", 17, { requestId: "p1", choice: "ok" }));
    assert.deepEqual(transcript.sentSinceUser().map((e) => [e.text, e.requestId]), [["deployed", undefined], ["approve it? [선택지: deploy]", "q1"]]);
    const sent: unknown[] = [];
    const refusals: string[] = [];
    const sender = createAgentThread({
      async run({ tools }) {
        for (let i = 0; i < 2; i++) {
          try { await tools.sendMessage("more"); } catch (error) { refusals.push((error as Error).message); }
        }
        return { sessionId: "s14", text: "ok", usage: {} };
      },
      async finishedTurn() { return false; },
    }, { transcript });
    const turn = (type: string, payload: unknown = "x", thread = sender) => thread.receive(
      { id: `ev-${type}`, type, source: "check", payload, threadId: "t3", createdAt: "" },
      { attempt: 1, emit: (input) => sent.push(input), composing() {}, endThread() {}, thread: { origin: { interface: "TelegramDM", address: 1 }, session: () => undefined, recordSession() {}, recordUi() {} } },
    );
    await turn("deploy.succeeded");
    assert.equal(refusals.length, 1);
    assert.ok(refusals[0]!.includes("deployed") && !refusals[0]!.includes("panel only"));
    assert.equal(sent.length, 1);
    await turn("telegram.message");
    assert.equal(refusals.length, 1);
    await turn("batch", { events: [{ type: "telegram.message", payload: {} }, { type: "telegram.message", payload: {} }] });
    assert.equal(refusals.length, 1, "messages sent in a row are the user speaking");
    // The Gemini backend sends its final text itself: the refusal goes back to the model instead of failing the turn.
    for (const again of [true, false]) {
      const before: number = sent.length;
      const asked: { role: string; content: string | null }[][] = [];
      const gemini = createAgentThread(geminiAppBackend({
        sessionsDir: join(tmp, `gemini-pile-${again}`), systemPromptFile: fileURLToPath(new URL("../../config/agent-thread.md", import.meta.url)), deps: {} as ToolDeps, catalog: ({ tools }) => [def("send_message", "", { text: STR }, ({ text }) => tools.sendMessage(text))],
        fetch: async () => (async (_url: unknown, init?: RequestInit) => {
          asked.push((JSON.parse(String(init?.body)) as { messages: { role: string; content: string | null }[] }).messages);
          const call = again && asked.length === 2;
          return new Response(JSON.stringify({ choices: [{ message: call ? { content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "send_message", arguments: JSON.stringify({ text: "needed" }) } }] } : { content: "a line" } }] }));
        }) as typeof fetch,
      }), { transcript });
      await turn("deploy.succeeded", "x", gemini);
      assert.ok(asked[1]?.at(-1)?.content?.includes("deployed"));
      assert.equal(sent.length - before, again ? 1 : 0);
    }
    transcript.record("other", "in", event("u2", "user.decision", 1, { requestId: "r", choice: "deploy" }));
    await turn("deploy.succeeded");
    assert.deepEqual([refusals.length, sent.length], [1, 8]);
  }
  passed = true;
} finally {
  await finish(passed);
}
