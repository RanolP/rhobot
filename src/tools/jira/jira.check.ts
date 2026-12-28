// Checks: what the Jira tools ask of the backends (the backends: scripts/checks). Run alone: node src/tools/jira/jira.check.ts.
import assert from "node:assert/strict";
import { finish } from "../../../scripts/check-light.ts";
import { jiraTools } from "./index.ts";

let passed = false;
try {
  const steps: unknown[][] = [];
  const step = (name: string) => async (...a: unknown[]) => { steps.push([name, ...a]); return "ok"; };
  const tools = jiraTools({
    reads: { info: async () => "INFO", show: async (_k: string, p?: string, v?: string) => (v === "html" ? `HTML${p ?? ""}` : "DESC"), comments: async () => "COMMENTS", search: step("search"), commentAdd: step("comment") },
    flow: { flow: step("flow"), move: step("move") },
    edit: { status: (h: string) => `staged by ${h}`, drop: step("drop"), queue: step("queue"), apply: step("apply") },
  } as never, "t", ["delete", "text"]);
  const call = async (name: string, args: object) => { const tool = tools.find((t) => t.name === name); assert.ok(tool, name); return tool.run(args); };

  // Regression caught: jira_show loses a view, or folding the staged-edit list into jira_edit drops one of its actions.
  assert.deepEqual([await call("jira_show", { key: "A-1" }), await call("jira_show", { key: "A-1", view: "comments" }), await call("jira_show", { key: "A-1", view: "html", pointer: "/1" })], ["INFO\n\nDESC", "COMMENTS", "HTML/1"]);
  await assert.rejects(call("jira_show", { key: "A-1", pointer: "/1" }), /html view only/);
  assert.equal(await call("jira_edit", { op: "status" }), "staged by t");
  await call("jira_edit", { op: "drop", n: 2 });
  await call("jira_edit", { op: "delete", key: "A-1", selector: "h2" });
  await assert.rejects(call("jira_edit", { op: "delete", selector: "h2" }), /needs key/);
  await assert.rejects(call("jira_edit", { op: "replace", key: "A-1" }), "only the ops the edits know");
  assert.deepEqual(steps.splice(0), [["drop", 2, undefined, "t"], ["queue", { key: "A-1", op: "delete", selector: "h2" }, "t"]]);

  // The staged edits applied are the thread's own.
  await call("jira_edit_apply", {});
  await call("jira_search", { jql: "project = A", max: 3 });
  await call("jira_comment_add", { key: "A-1", text: "hi" });
  await call("jira_flow", { key: "A-1" });
  await call("jira_move", { key: "A-1", target: "Done" });
  assert.deepEqual(steps, [["apply", undefined, "t"], ["search", "project = A", { max: 3 }], ["comment", "A-1", "hi"], ["flow", "A-1", undefined], ["move", "A-1", "Done"]]);
  passed = true;
} finally {
  await finish(passed);
}
