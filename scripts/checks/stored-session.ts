// Checks: what a stored session says of its turns and calls. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { transcriptStamp } from "../../src/threads/sdk-env.ts";
import { toolUseIds, turnFinished } from "../../src/threads/tool-calls.ts";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  // s9. Regression caught: with parallel calls, the first result read as the end of all of them.
  assert.deepEqual(toolUseIds({ content: [{ type: "text", text: "x" }, { type: "tool_use", id: "a" }, { type: "tool_use", id: "b" }] }, "tool_use"), ["a", "b"]);
  assert.deepEqual(toolUseIds({ content: [{ type: "tool_result", tool_use_id: "a" }] }, "tool_result"), ["a"]);
  // s3. Regression caught: text written between tool calls counts as the turn's end, so a turn cut mid-work by a restart is
  // taken for answered and never resumed; or an earlier cut attempt hides that the redelivered one finished.
  {
    const user = (...content: unknown[]) => ({ type: "user", message: { role: "user", content } });
    const reply = (stop_reason: string | null, ...content: unknown[]) => ({ type: "assistant", message: { role: "assistant", stop_reason, content } });
    const ask = user({ type: "text", text: "[event ev-3] webchat.message\nmeasure it" });
    const said = { type: "text", text: "measuring now" };
    const call = { type: "tool_use", id: "c1", name: "x", input: {} };
    const result = user({ type: "tool_result", tool_use_id: "c1", content: "[event ev-3]" });
    const done = reply("end_turn", { type: "text", text: "done" });
    const cases: [string, { type: string; message: unknown }[], boolean][] = [
      ["cut while a call runs", [ask, reply(null, said), reply("tool_use", call)], false],
      ["cut after a result", [ask, reply("tool_use", said, call), result], false],
      ["cut between a text and its call", [ask, reply("tool_use", said)], false],
      ["finished", [ask, reply("tool_use", said, call), result, done], true],
      ["finished, then another prompt was cut", [ask, done, user({ type: "text", text: "[event ev-4] x" }), reply("tool_use", call)], true],
      ["cut once, finished when redelivered", [ask, reply("tool_use", call), ask, done], true],
      ["finished prompt absent", [done], false],
    ];
    for (const [name, messages, want] of cases) assert.equal(turnFinished(messages, "[event ev-3]"), want, name);
  }
  // The panel's tool-call cache stamps a transcript by a stat at Claude Code's path, not by reading it.
  {
    const config = join(tmp, "claude-config");
    const cwd = "/Users/x/Library/Application Support/rhobot/agent-cwd";
    const dir = join(config, "projects", "-Users-x-Library-Application-Support-rhobot-agent-cwd");
    mkdirSync(dir, { recursive: true });
    assert.equal(transcriptStamp("abc-1", cwd, config), undefined);
    writeFileSync(join(dir, "abc-1.jsonl"), "{}\n");
    const first = transcriptStamp("abc-1", cwd, config);
    assert.match(first ?? "", /^stat:[\d.]+:3$/);
    appendFileSync(join(dir, "abc-1.jsonl"), "{}\n");
    assert.notEqual(transcriptStamp("abc-1", cwd, config), first);
    assert.equal(transcriptStamp("../abc-1", cwd, config), undefined);
  }
  passed = true;
} finally {
  await finish(passed);
}
