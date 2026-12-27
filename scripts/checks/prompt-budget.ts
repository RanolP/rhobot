// Checks: the prompts' size budget. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { finish } from "../check-light.ts";

let passed = false;
try {
  // ab3. Ratchet: patched-on exception rules pile up in the prompts and break the state machine they describe. A prompt may not
  // grow past its budget (adding a rule means deleting or merging another, or raising the budget visibly in the diff), and a
  // budget may not sit far above the text (what a refactor removed cannot quietly come back).
  // Raising a budget is allowed, but every raise since the last state-machine audit is debt: once the growth past the audited
  // sizes passes maxDebt, no layer deploys until the audit (skill state-machine-audit) refactors and records the new audited sizes.
  const budget = JSON.parse(await readFile(new URL("../../config/prompt-budget.json", import.meta.url), "utf8")) as { slack: number; maxDebt: number; files: Record<string, number>; audited: Record<string, number> };
  let debt = 0;
  for (const [file, max] of Object.entries(budget.files)) {
    const size = [...(await readFile(new URL(`../../${file}`, import.meta.url), "utf8"))].length;
    assert.ok(size <= max, `${file} is ${size} chars, over its budget ${max}: delete or merge a rule (refactor) before adding one, or raise the budget in config/prompt-budget.json`);
    assert.ok(max - size <= budget.slack, `${file} is ${size} chars, ${max - size} under its budget ${max}: lower the budget in config/prompt-budget.json to ${size}`);
    const audited = budget.audited[file];
    assert.ok(audited !== undefined, `${file} has no audited size in config/prompt-budget.json`);
    debt += Math.max(0, size - audited);
  }
  assert.ok(debt <= budget.maxDebt, `prompts grew ${debt} chars since the last state-machine audit (limit ${budget.maxDebt}): run the state-machine-audit skill, refactor the patched-on rules away, then set "audited" in config/prompt-budget.json to the new sizes`);
passed = true;
} finally {
  await finish(passed);
}
