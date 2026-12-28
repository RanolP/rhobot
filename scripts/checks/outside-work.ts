// Checks: work details stay out of the tools that send them off this machine. Run alone: node scripts/checks/outside-work.ts.
import assert from "node:assert/strict";
import { outsideWorkOffenders } from "../../src/guard/outbound.ts";
import { finish } from "../check-light.ts";

let passed = false;
try {
  // Regression caught: remote_task, merged from two tools, lost the gate for the text that steers a running session.
  assert.equal(outsideWorkOffenders("remote_task", { action: "send", id: "s1", text: "acmecorp login" }, ["acmecorp"]).length, 1);
  passed = true;
} finally {
  await finish(passed);
}
