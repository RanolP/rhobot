// Checks: the tools on the agent's own worktree. Run alone: node src/tools/worktree/worktree.check.ts.
import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { finish, tmp, together } from "../../../scripts/check-light.ts";
import { commitText, sourceRepo } from "../../../scripts/check-repo.ts";
import { gitTool, lspTool, promptBenchTool, reviewBenchTool, selfMoveTool, selfRemoveTool } from "./index.ts";

let passed = false;
try {
  await together(readGit, selfMove, selfRm, handedOn);
  passed = true;
} finally {
  await finish(passed);
}

/** Regression caught: the git tool accepts a writing flag, or stops reading the worktree. A repository of its own, not this checkout: asking git about the checkout would run this file again for every change in it. */
async function readGit(): Promise<void> {
  const repo = join(tmp, "repo");
  sourceRepo(repo, { "a.txt": "a\n" });
  const git = gitTool({ worktree: repo });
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
  const move = selfMoveTool({ worktree: wt });
  const args = { from: "src/a.ts", to: "src/new.ts", start: 2, end: 3, first: "two", last: "three" };
  for (const [bad, why] of [[{ first: "three" }, /line 2 begins/], [{ end: 9 }, /not in/], [{ to: "package.json" }, /not under/], [{ to: "src/out/x.ts" }, /not under/], [{ to: "../x.ts" }, /not under/], [{ to: "src/a.ts" }, /same file/], [{ to: "src/same.ts" }, /same file/]] as const) await assert.rejects(async () => move.run({ ...args, ...bad }), why);
  assert.equal(read("src/a.ts"), "one\n  two `\\n${x}`\r\nthree\nfour", "a refusal writes nothing");
  assert.deepEqual(await move.run(args), { moved: 2, to_line: 1 });
  assert.deepEqual([read("src/a.ts"), read("src/new.ts")], ["one\nfour", "  two `\\n${x}`\r\nthree\n"]);
  assert.deepEqual(await move.run({ from: "src/a.ts", to: "src/b.ts", start: 2, end: 2, first: "four", last: "four" }), { moved: 1, to_line: 2 });
  assert.deepEqual([read("src/a.ts"), read("src/b.ts")], ["one\n", "head\nfour\n"]);
  // Regression caught: a block could not start a new folder, and a refusal must leave no folder behind, nor one outside through a link.
  await assert.rejects(async () => move.run({ ...args, from: "src/b.ts", to: "src/p/q/x.ts", start: 1, end: 1, first: "wrong", last: "head" }), /line 1 begins/);
  await assert.rejects(async () => move.run({ ...args, from: "src/b.ts", to: "src/out/p/x.ts", start: 1, end: 1, first: "head", last: "head" }), /not under/);
  assert.deepEqual([existsSync(join(wt, "src/p")), existsSync(join(wt, "node_modules/p"))], [false, false]);
  assert.deepEqual(await move.run({ from: "src/b.ts", to: "src/p/q/x.ts", start: 2, end: 2, first: "four", last: "four" }), { moved: 1, to_line: 1 });
  assert.deepEqual([read("src/b.ts"), read("src/p/q/x.ts")], ["head\n", "four\n"]);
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
  const remove = selfRemoveTool({ worktree: wt });
  await assert.rejects(async () => remove.run({ paths: ["new.ts", "secret"] }), /git ignores secret/);
  assert.ok(existsSync(join(wt, "new.ts")) && existsSync(join(wt, "secret")), "a refusal removes nothing");
  const out = (await remove.run({ paths: ["old.ts", "new.ts"] })) as { removed: string[]; saved: Record<string, string> };
  assert.deepEqual([out.removed, Object.keys(out.saved), existsSync(join(wt, "old.ts")), existsSync(join(wt, "new.ts"))], [["old.ts", "new.ts"], ["new.ts"], false, false]);
  assert.equal(commitText(wt, out.saved["new.ts"]!), "new\n");
}

/** Regression caught: a tool runs before its worktree is made, or drops an argument on the way to what does the work. */
async function handedOn(): Promise<void> {
  const did: unknown[] = [];
  const at = { worktree: "/w", ensure: async () => did.push("made") };
  const note = (name: string) => async (...args: unknown[]) => { did.push([name, ...args]); return name; };
  const benches = async () => ({ runReviewBench: note("review"), runPromptBench: note("prompt") });
  const lsp = lspTool(at, async () => ({ lspQuery: note("lsp") }));
  assert.equal(await lsp.run({ action: "hover", path: "src/a.ts", line: 3, symbol: "x" }), "lsp");
  assert.equal(await reviewBenchTool(at, benches).run({ reviewer: "openai:models" }), "review");
  assert.equal(await promptBenchTool(at, benches).run({ refs: ["a", "b"], cases: [{ label: "l", conversation: "c" }], effort: "low" }), "prompt");
  assert.deepEqual(did, [
    "made", ["lsp", "/w", { action: "hover", path: "src/a.ts", line: 3, symbol: "x" }],
    "made", ["review", "/w", { reviewer: "openai:models", items: [] }],
    "made", ["prompt", "/w", { refs: ["a", "b"], cases: [{ label: "l", conversation: "c" }], repeat: 3, file: "config/agent-thread.md", model: "opus", effort: "low" }],
  ]);
}
