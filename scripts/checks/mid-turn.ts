// Checks: events that come while a thread is mid-turn. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { Orchestrator } from "../../src/orchestrator/orchestrator.ts";
import { ScriptedRouter } from "../../src/router/scripted.ts";
import { createAgentThread, type AgentBackend } from "../../src/threads/agent-thread.ts";
import { finish, logs, tmp, until } from "../check-light.ts";

let passed = false;
try {
  // bf. Regression caught: events arriving while a thread is mid-turn start their own turns instead of merging into one prompt for the next turn.
  const bfPrompts: string[] = [];
  let bfRelease: (() => void) | undefined;
  const bfBackend: AgentBackend = {
    async run({ prompt }) {
      bfPrompts.push(prompt);
      if (bfPrompts.length === 1) await new Promise<void>((resolve) => { bfRelease = resolve; });
      return { sessionId: "bf", text: "", usage: {} };
    },
  };
  const bfRouter = new ScriptedRouter(() => { const [t] = bfOrch.threads.list(); return t === undefined ? "새 스레드" : `thread:${t.id}`; });
  const bfDir = join(tmp, "durable-bf");
  const bfOrch: Orchestrator = new Orchestrator({ router: bfRouter, interfaces: () => [], threadHandler: createAgentThread(bfBackend), unspecifiedFile: join(bfDir, "u.jsonl"), dataDir: bfDir, log: (m) => logs.push(m) });
  bfOrch.start();
  bfOrch.submit("src", { type: "first", payload: "one" });
  await until(() => bfPrompts.length === 1, "first turn to start");
  bfOrch.submit("src", { type: "second", payload: "two" });
  bfOrch.submit("src", { type: "third", payload: "three" });
  await until(() => bfRouter.requests.length === 3, "mid-turn events to be routed");
  assert.equal(bfPrompts.length, 1); // the thread is busy: they wait
  bfRelease?.();
  await bfOrch.idle();
  assert.equal(bfPrompts.length, 2);
  assert.match(bfPrompts[1] ?? "", /^\[event [^\]]+\] batch\n[\s\S]*"two"[\s\S]*"three"/);
  await bfOrch.stop();
  passed = true;
} finally {
  await finish(passed);
}
