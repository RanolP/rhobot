// Checks: the lint of outgoing messages. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { createMessageLintGate, lintMessage } from "../../src/threads/message-lint.ts";
import { finish } from "../check-light.ts";

let passed = false;
try {
    // Message lint: messages of the kind rhobot actually sends must pass (no false positives), and the slips it exists
    // for must be caught; the identical resend overrides once, per thread.
    {
      const clean = [
        "배포됐어.",
        "<b>큐잉</b> 올렸어, 승인해 줘.",
        "로그는 <code>/Users/me/app/log.txt</code>에 있어.",
        "<pre>~/project/src/a.ts\n**raw**</pre> 이걸 고쳤어.",
        "원문은 <a href=\"https://example.com/a_b/c.md\">여기</a>야. https://github.com/o/r/blob/main/notes/x.md 도 봐.",
        "10*2*3 = 60이고 a*b 꼴이야.",
        "스펙 경계는 \"항상 / 먼저 물을 것 / 절대 금지\" 세 칸이야.",
        "ISBN은 판본은 나타내지만 불편해¹.\n\n[1]: https://news.hada.io/topic?id=1",
      ];
      for (const t of clean) assert.deepEqual(lintMessage(t), [], `false positive: ${t}`);
      const dirty: [string, string][] = [
        ["**배포** 됐어.", "markdown-bold"],
        ["`self_deploy`로 올렸어.", "markdown-code"],
        ["[글](https://example.com) 읽었어.", "markdown-link"],
        ["노트는 /Users/me/notes/a.md 에 있어.", "local-path"],
        ["research/links/x.md 에 정리해 뒀어.", "memory-path"],
      ];
      for (const [t, rule] of dirty) assert.deepEqual(lintMessage(t).map((h) => h.rule), [rule], `missed ${rule}: ${t}`);
      const gate = createMessageLintGate("lint-a");
      assert.throws(() => gate("**x**"), /message lint/);
      gate("**x**");
      assert.throws(() => gate("**x**"), /message lint/, "override is spent after one resend");
      assert.throws(() => createMessageLintGate("lint-b")("`y`"), /message lint/);
      createMessageLintGate("lint-b")("`y`");
    }
  passed = true;
} finally {
  await finish(passed);
}
