// Checks: code_run's allowlist and the tools on the agent's own worktree. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OkfMemory } from "../../src/memory/okf.ts";
import type { AgentTools } from "../../src/threads/agent-thread.ts";
import { CODE_RUN_TOOLS, toolCatalog } from "../../src/threads/tools.ts";
import { commitText, sourceRepo } from "../check-git.ts";
import { finish, tmp, together } from "../check-light.ts";

/** A tool of an agent whose own worktree is at path. */
const toolAt = (worktree: string, name: string) =>
  toolCatalog({ tools: {} as AgentTools, deps: { deploy: { worktree, run: async () => ({ sha: "", committed: false, approvalRequest: "" }) } } }).find((t) => t.name === name)!;

let passed = false;
try {
  await together(codeRun, gitTool, selfMove, selfRm);
  passed = true;
} finally {
  await finish(passed);
}

/** Regression caught: code_run reaches a tool outside its read-only allowlist, or stops chaining tool calls. */
async function codeRun(): Promise<void> {
  const mem = new OkfMemory(join(tmp, "code-run-mem"));
  mem.write("notes/a.md", { type: "note" }, "alpha body");
  const cat = toolCatalog({ tools: {} as AgentTools, deps: { memory: mem } });
  assert.ok(!cat.some((t) => t.name === "git"), "git needs a worktree");
  const run = cat.find((t) => t.name === "code_run")!;
  assert.ok(run && !CODE_RUN_TOOLS.has("send_message") && !CODE_RUN_TOOLS.has("memory_write"));
  const value = async (code: string) => ((await run.run({ code })) as { value: unknown }).value;
  assert.deepEqual(await Promise.all([
    value("const r = await tools.recall({source:'memory',path:'notes/a.md'}); return String(r).includes('alpha');"),
    value("return typeof tools.send_message + typeof tools.memory_write;"),
  ]), [true, "undefinedundefined"]);
}

/** Regression caught: the git tool accepts a writing flag, or stops reading the worktree. A repository of its own, not this checkout: asking git about the checkout would run this file again for every change in it. */
async function gitTool(): Promise<void> {
  const repo = join(tmp, "repo");
  sourceRepo(repo, { "a.txt": "a\n" });
  const git = toolAt(repo, "git");
  assert.ok(git && CODE_RUN_TOOLS.has("git"));
  assert.ok(String(await git.run({ command: "rev-parse", args: ["--is-inside-work-tree"] })).includes("true"));
  await assert.rejects(async () => git.run({ command: "log", args: ["--output=/tmp/x"] }), /not allowed/);
  await assert.rejects(async () => git.run({ command: "branch", args: ["newbranch"] }), /only listing/);
}

/** Regression caught: self_move loses or changes a line, moves by a stale line number, or writes outside the source directories. */
async function selfMove(): Promise<void> {
  const wt = join(tmp, "move");
  for (const d of ["src", "node_modules"]) mkdirSync(join(wt, d), { recursive: true });
  symlinkSync(join(wt, "node_modules"), join(wt, "src", "out"));
  const read = (f: string) => readFileSync(join(wt, f), "utf8");
  writeFileSync(join(wt, "src/a.ts"), "one\n  two `\\n${x}`\r\nthree\nfour");
  writeFileSync(join(wt, "src/b.ts"), "head");
  // A second name of the same file, as src/A.ts is on a case-insensitive disk.
  linkSync(join(wt, "src/a.ts"), join(wt, "src/same.ts"));
  const move = toolAt(wt, "self_move");
  const args = { from: "src/a.ts", to: "src/new.ts", start: 2, end: 3, first: "two", last: "three" };
  for (const [bad, why] of [[{ first: "three" }, /line 2 begins/], [{ end: 9 }, /not in/], [{ to: "package.json" }, /not under/], [{ to: "src/out/x.ts" }, /not under/], [{ to: "../x.ts" }, /not under/], [{ to: "src/a.ts" }, /same file/], [{ to: "src/same.ts" }, /same file/]] as const) await assert.rejects(async () => move.run({ ...args, ...bad }), why);
  assert.equal(read("src/a.ts"), "one\n  two `\\n${x}`\r\nthree\nfour", "a refusal writes nothing");
  assert.deepEqual(await move.run(args), { moved: 2, to_line: 1 });
  assert.deepEqual([read("src/a.ts"), read("src/new.ts")], ["one\nfour", "  two `\\n${x}`\r\nthree\n"]);
  assert.deepEqual(await move.run({ from: "src/a.ts", to: "src/b.ts", start: 2, end: 2, first: "four", last: "four" }), { moved: 1, to_line: 2 });
  assert.deepEqual([read("src/a.ts"), read("src/b.ts")], ["one\n", "head\nfour\n"]);
  // A draft in a scratch folder can be moved in, but nothing is moved out to one.
  mkdirSync(join(wt, ".tmp-x"));
  writeFileSync(join(wt, ".tmp-x/d.js"), "draft\n");
  await assert.rejects(async () => move.run({ from: "src/b.ts", to: ".tmp-x/e.js", start: 1, end: 1, first: "head", last: "head" }), /not under/);
  assert.deepEqual(await move.run({ from: ".tmp-x/d.js", to: "src/d.js", start: 1, end: 1, first: "draft", last: "draft" }), { moved: 1, to_line: 1 });
  assert.deepEqual([read(".tmp-x/d.js"), read("src/d.js")], ["", "draft\n"]);
}

/** Regression caught: self_rm leaves the agent's own new file stuck in the worktree, loses its text, or deletes an ignored file. */
async function selfRm(): Promise<void> {
  const wt = join(tmp, "rm");
  sourceRepo(wt, { ".gitignore": "secret\n", "old.ts": "old\n" });
  writeFileSync(join(wt, "new.ts"), "new\n");
  writeFileSync(join(wt, "secret"), "s\n");
  const remove = toolAt(wt, "self_rm");
  await assert.rejects(async () => remove.run({ paths: ["new.ts", "secret"] }), /git ignores secret/);
  assert.ok(existsSync(join(wt, "new.ts")) && existsSync(join(wt, "secret")), "a refusal removes nothing");
  const out = (await remove.run({ paths: ["old.ts", "new.ts"] })) as { removed: string[]; saved: Record<string, string> };
  assert.deepEqual([out.removed, Object.keys(out.saved), existsSync(join(wt, "old.ts")), existsSync(join(wt, "new.ts"))], [["old.ts", "new.ts"], ["new.ts"], false, false]);
  assert.equal(commitText(wt, out.saved["new.ts"]!), "new\n");
}
