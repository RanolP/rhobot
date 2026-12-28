// Checks: task-git (the clone and the worktrees of a code task, against real git; task-files has what a worktree holds, and the other checks of code tasks answer for git). Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { addSource, addWorktree, fetchPr, gitDirOf, originAt, originFile, refreshClone, removeWorktree, worktreeFacts } from "../../src/code/task-git.ts";
import { runCommand as run } from "../../src/supervisor/releases.ts";
import { tmp, finish, together } from "../check-light.ts";
import { bareRepo, cloneRepo, commitAll, putCommit, rev, setRef } from "../check-git.ts";

const files = { "README.md": "hi\n" };
let passed = false;
try {
  await together(followsOrigin, worktrees);
  passed = true;
} finally {
  await finish(passed);
}

async function followsOrigin(): Promise<void> {
  const origin = join(tmp, "origin.git");
  const clone = join(tmp, "clone");
  const base = bareRepo(origin, files);
  cloneRepo(origin, clone, base);
  // Regression caught: the sandbox cannot fetch a private repo, so a follow-up asking for a rebase saw the base as it was at the start.
  const moved = putCommit(origin, "base moved", { ...files, "moved.md": "moved\n" }, base);
  setRef(origin, "refs/heads/main", moved);
  const pr = putCommit(origin, "theirs", { ...files, "pr.md": "x" }, base);
  setRef(origin, "refs/pull/7/head", pr);
  assert.equal(await refreshClone(run, clone, "acme/web", undefined), "main", "the remote default branch");
  assert.equal(rev(clone, "refs/remotes/origin/main"), moved, "the base as it is now");
  assert.deepEqual(await Promise.all([originAt(run, clone, "main"), originFile(run, clone, "main", "moved.md"), originFile(run, clone, "main", ".npmrc")]), [moved.slice(0, 7), "moved\n", ""]);
  assert.equal(rev(clone, await fetchPr(run, clone, 7)), pr);
  await assert.rejects(refreshClone(run, clone, "acme/web", "nope"), /acme\/web has no branch nope on origin/);
}

async function worktrees(): Promise<void> {
  const origin = join(tmp, "origin2.git");
  const clone = join(tmp, "clone2");
  const base = bareRepo(origin, files);
  cloneRepo(origin, clone, base);
  const branch = "rhobot/code/ct_1";
  const dir = join(tmp, "work", "ct_1");
  await addWorktree(run, clone, dir, branch, "origin/main");
  assert.equal(readFileSync(join(dir, "README.md"), "utf8"), "hi\n");
  assert.equal(realpathSync(await gitDirOf(run, dir)), realpathSync(join(clone, ".git")));
  const one = commitAll(dir, "change 1", { ...files, "f1.txt": "x" });
  assert.equal(rev(clone, `refs/heads/${branch}`), one, "on its own branch");
  // A verify's worktree is at the exact commit, on no branch.
  await addWorktree(run, clone, join(tmp, "work", "cv_1"), undefined, one);
  assert.equal(readFileSync(join(clone, ".git", "worktrees", "cv_1", "HEAD"), "utf8").trim(), one);

  // Sources: another repo the task reads is checked out inside the worktree, and is no uncommitted change.
  const old = join(tmp, "old");
  cloneRepo(origin, old, base);
  const source = join(dir, ".rhobot-sources", "acme__old");
  assert.equal(await addSource(run, dir, "acme/old", { clone: old, base: "main" }), `${source} (origin/main at ${base.slice(0, 7)})`);
  assert.equal(readFileSync(join(source, "README.md"), "utf8"), "hi\n", "readable inside the worktree");
  assert.equal((await worktreeFacts(run, dir, "main"))?.status, "");

  await removeWorktree(run, clone, dir, branch);
  assert.ok(!existsSync(dir), "worktree removed");
  assert.equal(rev(clone, `refs/heads/${branch}`), undefined, "and its branch");
  assert.equal(await worktreeFacts(run, dir, "main"), undefined);
}
