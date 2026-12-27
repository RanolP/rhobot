// Checks: the verdict block of a code review. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { parseReviewBlock } from "../../src/code/code-tasks.ts";
import { finish } from "../check-light.ts";

let passed = false;
try {
  {
    const block = (json: string) => `review text\n\`\`\`rhobot-review\n${json}\n\`\`\`\n`;
    assert.deepEqual(parseReviewBlock("looks fine, ship"), { verdict: "unrecorded", reason: "no rhobot-review block" });
    assert.equal(parseReviewBlock(block("{oops")).verdict, "unrecorded");
    assert.equal(parseReviewBlock(block('{"verdict":"ship","findings":[{"class":"finding","severity":"high"}]}')).verdict, "unrecorded");
    assert.equal(parseReviewBlock(block('{"verdict":"incomplete","findings":[]}')).verdict, "unrecorded");
    assert.deepEqual(parseReviewBlock(block('{"verdict":"ship_after_fixes","findings":[{"class":"finding","severity":"medium"},{"class":"finding","severity":"high"},{"class":"candidate","severity":"critical"}]}')), { verdict: "ship_after_fixes", findings: 2, candidates: 1, worst: "high" });
    assert.deepEqual(parseReviewBlock(block('{"verdict":"ship","findings":[]}')), { verdict: "ship", findings: 0, candidates: 0 });
  }
  passed = true;
} finally {
  await finish(passed);
}
