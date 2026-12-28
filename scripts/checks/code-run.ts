// Checks: code_run's allowlist and the calls it chains. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { OkfMemory } from "../../src/memory/okf.ts";
import type { AgentTools } from "../../src/threads/agent-thread.ts";
import { CODE_RUN_TOOLS, toolCatalog } from "../../src/threads/tools.ts";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  await codeRun();
  passed = true;
} finally {
  await finish(passed);
}

/** Regression caught: code_run reaches a tool outside its read-only allowlist, or stops chaining tool calls. */
async function codeRun(): Promise<void> {
  const mem = new OkfMemory(join(tmp, "code-run-mem"));
  mem.write("notes/a.md", { type: "note" }, "alpha body");
  const cat = toolCatalog({ tools: {} as AgentTools, deps: { memory: mem } });
  // The families kept in files of their own are in the catalog, those on the worktree only with one.
  const deploy = { worktree: tmp, run: async () => ({ sha: "", committed: false, approvalRequest: "" }) };
  const worktree = ["git", "lsp", "self_move", "self_rm"];
  const offered = toolCatalog({ tools: {} as AgentTools, deps: { memory: mem, deploy } }).map((t) => t.name);
  assert.deepEqual([...worktree, "image_edit", "memory_repo"].filter((name) => !offered.includes(name)), []);
  assert.deepEqual(cat.map((t) => t.name).filter((name) => worktree.includes(name)), [], "these need a worktree");
  const run = cat.find((t) => t.name === "code_run")!;
  assert.ok(run && CODE_RUN_TOOLS.has("git") && !CODE_RUN_TOOLS.has("send_message") && !CODE_RUN_TOOLS.has("memory_write"));
  const value = async (code: string) => ((await run.run({ code })) as { value: unknown }).value;
  assert.deepEqual(await Promise.all([
    value("const r = await tools.recall({source:'memory',path:'notes/a.md'}); return String(r).includes('alpha');"),
    value("return typeof tools.send_message + typeof tools.memory_write;"),
  ]), [true, "undefinedundefined"]);
}
