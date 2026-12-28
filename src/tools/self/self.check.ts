// Checks: what a deploy's message may be, who is said to approve it, and what the self-review shows. Run alone: node src/tools/self/self.check.ts.
import assert from "node:assert/strict";
import { finish } from "../../../scripts/check-light.ts";
import { reviewTool, selfTools } from "./index.ts";

let passed = false;
try {
  const runs: unknown[][] = [];
  let tier: object = {};
  const run = async (...a: unknown[]) => { runs.push(a); return { sha: "s", committed: true, approvalRequest: "q", ...tier }; };
  assert.deepEqual(selfTools({ worktree: "/w", run }).map((t) => t.name), ["self_deploy"]);
  const tools = selfTools({ worktree: "/w", run, check: async () => "checked", withdraw: async (id, why) => { runs.push([id, why]); return { withdrawn: true }; } });
  const call = async (name: string, args: object) => { const tool = tools.find((t) => t.name === name); assert.ok(tool, name); return tool.run(args); };
  assert.equal(await call("self_check", {}), "checked");

  // Nothing is committed under a message the user cannot read in one line.
  for (const [message, why] of [[" ", /empty/], ["a\nb", /more than one line/], ["가".repeat(61), /61 characters long/]] as const) await assert.rejects(call("self_deploy", { message }), why);
  assert.deepEqual(runs, []);
  const approver = async (is: object) => { tier = is; return ((await call("self_deploy", { message: "가".repeat(60) })) as { approver: string }).approver; };
  assert.match(await approver({}), /^user/);
  assert.match(await approver({ llmReview: true }), /^AI reviewer/);
  assert.match(await approver({ autoApproved: true }), /^none/);
  runs.length = 0;
  await call("self_deploy", { message: " m ", review_reply: " ", expect: "e".repeat(400), ran: " r " });
  await call("self_deploy_withdraw", { request_id: " q1 ", why: " w " });
  assert.deepEqual(runs, [["m", undefined, "e".repeat(300), "r"], ["q1", "w"]]);

  // The tools part names what was offered and never called, and what was called but is gone; a section comes alone.
  const review = reviewTool({ usage: (days) => days, deploys: () => "d", feedback: () => "f", limits: () => "l", capture: () => "c", tools: () => ({ tools: [{ tool: "used" }, { tool: "gone" }] }) }, new Set(["used", "idle"]));
  const tooling = { tools: [{ tool: "used" }, { tool: "gone" }], unused: ["idle"], notInCatalog: ["gone"] };
  assert.deepEqual(await review.run({}), { tools: tooling, limits: "l", usage: 7, deploys: "d", feedback: "f" });
  assert.deepEqual([await review.run({ section: "tools" }), await review.run({ section: "capture" }), await review.run({ section: "usage", days: 3 })], [{ tools: tooling }, { capture: "c" }, { usage: 3 }]);
  passed = true;
} finally {
  await finish(passed);
}
