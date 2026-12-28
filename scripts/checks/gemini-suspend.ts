// Checks: how a Gemini app turn stops for a restart and goes on. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { RESUME_PROMPT, type AgentTools } from "../../src/threads/agent-thread.ts";
import { geminiAppBackend } from "../../src/threads/gemini-app-backend.ts";
import { def, STR } from "../../src/threads/tool-def.ts";
import type { ToolDeps } from "../../src/threads/tools.ts";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  // s7. Regression caught: a Gemini turn runs on through a drain, stops with a call that has no result (the app rejects the
  // transcript for good), runs a finished call again, loses the event, or sends its closing note as a second answer.
  for (const during of ["tool", "model"] as const) {
    const sent: string[] = [];
    const bodies: { role: string; content: string | null }[][] = [];
    let suspend: (() => void) | undefined;
    let since: (() => number | undefined) | undefined;
    const backend = geminiAppBackend({
      sessionsDir: join(tmp, `gemini-suspend-${during}`), systemPromptFile: fileURLToPath(new URL("../../config/agent-thread.md", import.meta.url)), deps: {} as ToolDeps, catalog: ({ tools }) => [def("send_message", "", { text: STR }, ({ text }) => tools.sendMessage(text))],
      fetch: async () => (async (_url: unknown, init?: RequestInit) => {
        bodies.push((JSON.parse(String(init?.body)) as { messages: { role: string; content: string | null }[] }).messages);
        const reply = (message: unknown) => new Response(JSON.stringify({ choices: [{ message }] }));
        if (bodies.length === 1) return reply({ content: null, tool_calls: ["c1", "c2"].map((id) => ({ id, type: "function", function: { name: "send_message", arguments: JSON.stringify({ text: `hi ${id}` }) } })) });
        if (during === "model" && bodies.length === 2) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
            assert.equal(since?.(), undefined);
            suspend?.();
          });
        }
        return reply({ content: "closing note" });
      }) as typeof fetch,
    });
    const tools = {
      startMessage() {},
      sendMessage(text: string) {
        sent.push(text);
        if (during === "tool" && sent.length === 1) { assert.ok(since?.() !== undefined); suspend?.(); }
      },
    } as unknown as AgentTools;
    const suspendable = (s: (() => void) | undefined, c?: () => number | undefined) => { suspend = s; since = c; };
    const first = await backend.run({ threadId: "t", prompt: "[event e1] work", tools, suspendable });
    assert.deepEqual([first.suspended, first.text, sent], ["clean", "", ["hi c1", "hi c2"]], during);
    const next = await backend.run({ threadId: "t", prompt: `[event e1] ${RESUME_PROMPT}`, sessionId: first.sessionId, tools, suspendable });
    assert.deepEqual([next.sessionId, next.suspended, next.text, sent.length], [first.sessionId, undefined, "closing note", 2], during);
    assert.deepEqual(bodies.at(-1)?.map((m) => m.role), ["system", "user", "assistant", "tool", "tool", "user"], during);
    assert.equal((await backend.toolCalls?.(first.sessionId))?.get("e1")?.length, 2, "the resumed event keeps its calls on the panel");
  }
  passed = true;
} finally {
  await finish(passed);
}
