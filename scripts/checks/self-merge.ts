// Checks: self_deploy beside a version deployed meanwhile. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCommand } from "../../src/supervisor/releases.ts";
import { ensureThreadWorktree, isAncestor, selfCommit } from "../../src/supervisor/self.ts";
import { writeState } from "../../src/supervisor/state.ts";
import { checkOut, gitAt as git, putCommit, rev, setRef, sourceRepo } from "../check-git.ts";
import { finish, tmp, together } from "../check-light.ts";

const A = { "a.txt": "one\n" };

let passed = false;
try {
  await together(
    // The user's own commit deployed elsewhere becomes the clean worktree's starting point on the next start.
    async () => {
      const dir = join(tmp, "start");
      const repo = join(dir, "repo");
      const one = sourceRepo(repo, A);
      const wt = await ensureThreadWorktree(runCommand, repo, dir, "t1");
      assert.equal(rev(wt, "HEAD"), one);
      const user = putCommit(repo, "user change", { ...A, "b.txt": "user\n" }, one);
      setRef(repo, "refs/heads/main", user);
      await ensureThreadWorktree(runCommand, repo, dir, "t1"); // no good version recorded yet: the base is the repo's HEAD
      assert.equal(rev(wt, "HEAD"), user);
    },
    // Diverged: the agent's commit is not on main, and the user deployed their own commit since. self_deploy keeps both.
    async () => {
      const dir = join(tmp, "diverged");
      const wt = join(dir, "wt");
      const one = sourceRepo(wt, A);
      const files = { ...A, "agent.txt": "agent\n" };
      const agent = putCommit(wt, "agent only", files, one);
      checkOut(wt, "work", agent, files);
      const user = putCommit(wt, "user only", { ...A, "user.txt": "user\n" }, one);
      writeState(dir, { good: user });
      await writeFile(join(wt, "agent.txt"), "agent 2\n");
      const both = await selfCommit(runCommand, wt, dir, "agent again");
      assert.deepEqual(await Promise.all([user, agent].map((sha) => isAncestor(runCommand, wt, sha, both.sha))), [true, true]);
      assert.deepEqual(await Promise.all(["user.txt", "agent.txt"].map((file) => readFile(join(wt, file), "utf8"))), ["user\n", "agent 2\n"]);
    },
    // A conflict with the running version leaves markers for the agent; its next call commits the resolution and deploys.
    async () => {
      const dir = join(tmp, "conflict");
      const wt = join(dir, "wt");
      const user = putConflict(dir, wt);
      await assert.rejects(selfCommit(runCommand, wt, dir, "conflicting"), /a\.txt/);
      assert.match(await readFile(join(wt, "a.txt"), "utf8"), /<<<<<<<.*>>>>>>>/s);
      // Asked again with the markers still there, it refuses instead of committing them.
      await assert.rejects(selfCommit(runCommand, wt, dir, "too early"), /markers are still in a\.txt/);
      await writeFile(join(wt, "a.txt"), "both sides\n");
      const resolved = await selfCommit(runCommand, wt, dir, "resolved");
      assert.equal(await isAncestor(runCommand, wt, user, resolved.sha), true);
      assert.equal(await readFile(join(wt, "a.txt"), "utf8"), "both sides\n");
    },
    // A restart finds the same conflict on a clean worktree: the worktree stays usable, without a half-made merge.
    async () => {
      const dir = join(tmp, "restart");
      const repo = join(dir, "repo");
      const one = sourceRepo(repo, A);
      const wt = await ensureThreadWorktree(runCommand, repo, dir, "t1");
      const agent = { "a.txt": "agent side\n" };
      checkOut(wt, "rhobot/thread/t1", putCommit(wt, "agent edits a", agent, one), agent);
      writeState(dir, { good: putCommit(repo, "user edits a", { "a.txt": "user side\n" }, one) });
      await ensureThreadWorktree(runCommand, repo, dir, "t1");
      assert.deepEqual([(await git(wt, "status", "--porcelain")).output.trim(), await readFile(join(wt, "a.txt"), "utf8")], ["", "agent side\n"]);
      await assert.rejects(selfCommit(runCommand, wt, dir, "conflicting again"), /a\.txt/);
    },
  );
  passed = true;
} finally {
  await finish(passed);
}

/** A checkout at wt with an uncommitted edit of a.txt, which the running version (returned) edited too. */
function putConflict(dir: string, wt: string): string {
  const one = sourceRepo(wt, A);
  const user = putCommit(wt, "user edits a", { "a.txt": "user side\n" }, one);
  writeState(dir, { good: user });
  writeFileSync(join(wt, "a.txt"), "agent side\n");
  return user;
}
