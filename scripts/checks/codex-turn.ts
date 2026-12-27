// Checks: how a Codex turn stops for a restart. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import type { ThreadEvent } from "@openai/codex-sdk";
import { followCodexTurn } from "../../src/threads/codex-backend.ts";
import { finish } from "../check-light.ts";

let passed = false;
try {
  // s8. Regression caught: a Codex turn is stopped while a call runs, or right at its end, before the model has read the
  // result (the session may lack it, so the resumed turn runs the call again); an answer that is done is thrown away.
  {
    const follow = async (steps: (ThreadEvent | "suspend")[]) => {
      let stopped = false;
      let seen = 0;
      let suspend: (() => void) | undefined;
      const turn = await followCodexTurn((async function* () {
        for (const step of steps) {
          if (stopped) throw new Error("aborted");
          if (step === "suspend") suspend?.();
          else { seen++; yield step; }
        }
        if (stopped) throw new Error("aborted");
      })(), () => { stopped = true; }, (s) => { suspend = s; });
      return [turn.suspended, turn.text, seen];
    };
    const item = (type: "item.started" | "item.completed", id: string, kind: string, text = "") => ({ type, item: { id, type: kind, text } }) as unknown as ThreadEvent;
    const done = { type: "turn.completed", usage: {} } as unknown as ThreadEvent;
    const a = [item("item.started", "1", "mcp_tool_call"), item("item.started", "2", "command_execution")];
    const b = [item("item.completed", "1", "mcp_tool_call"), item("item.completed", "2", "command_execution")];
    const think = item("item.completed", "3", "reasoning");
    const say = item("item.completed", "4", "agent_message", "answer");
    assert.deepEqual(await follow([...a, "suspend", ...b, think, say, done]), ["clean", "", 5]);
    assert.deepEqual(await follow([...a, ...b, "suspend", say, done]), [undefined, "answer", 6]);
    assert.deepEqual(await follow([think, "suspend", say, done]), ["clean", "", 1]);
    assert.deepEqual(await follow(["suspend", think, done]), ["cut", "", 0]);
    assert.deepEqual(await follow([think, say, done]), [undefined, "answer", 3]);
  }
  passed = true;
} finally {
  await finish(passed);
}
