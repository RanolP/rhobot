// Checks: a thread's worktree takes in what was deployed meanwhile when the thread starts again. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { runCommand } from "../../src/supervisor/run.ts";
import { writeState } from "../../src/supervisor/state.ts";
import { ensureThreadWorktree, threadBranch, threadWorktree } from "../../src/supervisor/thread-worktree.ts";
import { gitAt as git } from "../check-git.ts";
import { linkedCheckout, putCommit, rev, setRef, sourceRepo } from "../check-repo.ts";
import { finish, tmp, together } from "../check-light.ts";

const A = { "a.txt": "one\n" };

/** A repository and thread t1's worktree of it, made before; files: what the thread committed there since. */
function world(name: string, files?: Record<string, string>) {
  const dir = join(tmp, name);
  const repo = join(dir, "repo");
  const wt = threadWorktree(dir, "t1");
  const one = sourceRepo(repo, A);
  linkedCheckout(repo, wt, threadBranch("t1"), files === undefined ? one : putCommit(repo, "agent", files, one), files ?? A);
  return { dir, repo, wt, one, start: () => ensureThreadWorktree(runCommand, repo, dir, "t1") };
}

let passed = false;
try {
  await together(
    // The user's own commit deployed elsewhere becomes the clean worktree's starting point.
    async () => {
      const { repo, wt, one, start } = world("start");
      const user = putCommit(repo, "user change", { ...A, "b.txt": "user\n" }, one);
      setRef(repo, "refs/heads/main", user);
      assert.equal(await start(), wt); // no good version recorded yet: the base is the repo's HEAD
      assert.equal(rev(wt, "HEAD"), user);
    },
    // A conflict on a clean worktree: the worktree stays usable, without a half-made merge.
    async () => {
      const { dir, repo, wt, one, start } = world("conflict", { "a.txt": "agent side\n" });
      writeState(dir, { good: putCommit(repo, "user edits a", { "a.txt": "user side\n" }, one) });
      await start();
      assert.deepEqual([(await git(wt, "status", "--porcelain")).output.trim(), await readFile(join(wt, "a.txt"), "utf8")], ["", "agent side\n"]);
    },
  );
  passed = true;
} finally {
  await finish(passed);
}
