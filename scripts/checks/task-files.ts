// Checks: task-files (what a code task's worktree holds: its commits, changed files and tree, against real git). Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addWorktree, filesTree, headSha, shipFacts, shippable, worktreeFacts } from "../../src/code/task-git.ts";
import { runCommand as run } from "../../src/supervisor/releases.ts";
import { tmp, finish } from "../check-light.ts";
import { bareRepo, cloneRepo, commitAll } from "../check-git.ts";

let passed = false;
try {
  const origin = join(tmp, "origin.git");
  const clone = join(tmp, "clone");
  const files = { "README.md": "hi\n" };
  cloneRepo(origin, clone, bareRepo(origin, files));
  const dir = join(tmp, "work", "ct_1");
  await addWorktree(run, clone, dir, "rhobot/code/ct_1", "origin/main");

  const one = commitAll(dir, "change 1", { ...files, "f1.txt": "x" });
  const [head, facts] = await Promise.all([headSha(run, dir), worktreeFacts(run, dir, "main")]);
  assert.equal(head, one);
  assert.deepEqual([facts?.commits, facts?.diffstat.includes("f1.txt"), facts?.diffstat.includes("README.md"), facts?.status], [`${one.slice(0, 7)} change 1`, true, false, ""]);

  // The same files give the same tree, committed or not; the agent's staging stays as it was.
  const index = join(clone, ".git", "worktrees", "ct_1", "index");
  const clean = await filesTree(run, dir);
  writeFileSync(join(dir, "late.txt"), "x");
  const staged = readFileSync(index);
  const late = await filesTree(run, dir);
  assert.notEqual(late, clean);
  assert.deepEqual(readFileSync(index), staged);
  assert.deepEqual(await shippable(run, dir, "main"), { dirty: true, count: "1" });
  commitAll(dir, "late", { ...files, "f1.txt": "x", "late.txt": "x" });
  // The question is about the commits up to one sha, whatever came after it.
  const [tree, state, asked] = await Promise.all([filesTree(run, dir), shippable(run, dir, "main"), shipFacts(run, dir, "main", one)]);
  assert.equal(tree, late, "a commit changes no file");
  assert.deepEqual(state, { dirty: false, count: "2" });
  assert.ok(asked.log.includes("change 1") && !asked.log.includes("late") && asked.files.includes("f1.txt") && !asked.files.includes("late.txt"), JSON.stringify(asked));
  passed = true;
} finally {
  await finish(passed);
}
