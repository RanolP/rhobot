// Checks: how a turn may end, and the environment it runs in. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { sdkEnv } from "../../src/threads/sdk-env.ts";
import { QUIET_END, refusalLine, stopDecision } from "../../src/threads/turn-end.ts";
import { finish } from "../check-light.ts";

let passed = false;
try {
    // Stop hook: text-only endings are pushed back to the tools; silence, a reached user and the retry end normally
    assert.equal(stopDecision({ lastText: "hi", reached: false, active: false })?.decision, "block");
    assert.equal(stopDecision({ lastText: "hi", reached: true, active: false }), undefined);
    assert.equal(stopDecision({ lastText: "", reached: false, active: false }), undefined);
    assert.equal(stopDecision({ lastText: undefined, reached: false, active: false }), undefined);
    assert.equal(stopDecision({ lastText: "hi", reached: false, active: true }), undefined);
    // Already sent back this turn: the SDK's "no visible output" nag restarts with active false, and must not ping-pong
    assert.equal(stopDecision({ lastText: "hi", reached: false, active: false, blocked: true }), undefined);
    // A quiet turn has one ending that neither the hook nor the SDK's nag sends back; the hook, and the prompt every turn reads,
    // must name that same line. Text that only starts with it is still an answer the user would miss.
    assert.equal(stopDecision({ lastText: `${QUIET_END}\n`, reached: false, active: false }), undefined);
    assert.equal(stopDecision({ lastText: `${QUIET_END} 배포는 실패했어.`, reached: false, active: false })?.decision, "block");
    assert.ok(stopDecision({ lastText: "hi", reached: false, active: false })?.reason.includes(QUIET_END));
    assert.ok((await readFile(new URL("../../config/agent-thread.md", import.meta.url), "utf8")).includes(QUIET_END));
    // Claude Code's own "the user hasn't heard from you" nudge stays off: it cannot see send_message, so it asks for chatter
    assert.equal(sdkEnv("t").CLAUDE_CODE_SILENT_TURN_REMINDER, "0");
    // A refused request leaves a log line, whether another model answered in its place or the turn ended
    assert.match(refusalLine("t1", { type: "system", subtype: "model_refusal_fallback", original_model: "a", fallback_model: "b", api_refusal_category: "bio" }) ?? "", /thread t1\): a → b, category bio/);
    assert.match(refusalLine("t1", { type: "system", subtype: "model_refusal_no_fallback", original_model: "a", api_refusal_category: null }) ?? "", /a, no fallback, category unknown/);
    assert.equal(refusalLine("t1", { type: "system", subtype: "init" }), undefined);
    assert.equal(refusalLine("t1", { type: "result", subtype: "success" }), undefined);
  passed = true;
} finally {
  await finish(passed);
}
