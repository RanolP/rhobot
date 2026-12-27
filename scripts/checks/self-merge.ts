// Checks: self_deploy beside a version deployed meanwhile. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCommand } from "../../src/supervisor/releases.ts";
import { ensureThreadWorktree, selfCommit } from "../../src/supervisor/self.ts";
import { writeState } from "../../src/supervisor/state.ts";
import { gitAt as git, sourceRepo } from "../check-git.ts";
import { finish, tmp as dir } from "../check-light.ts";

let passed = false;
try {
  {
    const repo = join(dir, "repo");
    sourceRepo(repo, { "a.txt": "one\n" });
    const wt = await ensureThreadWorktree(runCommand, repo, dir, "t1");
    // The user's own commit deployed elsewhere becomes the clean worktree's starting point on the next start.
    await writeFile(join(repo, "b.txt"), "user\n");
    await git(repo, "add", "-A");
    await git(repo, "commit", "-q", "-m", "user change");
    const userHead = (await git(repo, "rev-parse", "HEAD")).output.trim();
    await ensureThreadWorktree(runCommand, repo, dir, "t1"); // no good version recorded yet: the base is the repo's HEAD
    assert.equal((await git(wt, "rev-parse", "HEAD")).output.trim(), userHead);
    // Diverged: the agent's commit is not on main, and the user deployed their own commit since. self_deploy keeps both.
    await writeFile(join(wt, "agent.txt"), "agent\n");
    await selfCommit(runCommand, wt, dir, "agent only");
    await writeFile(join(repo, "user.txt"), "user\n");
    await git(repo, "add", "-A");
    await git(repo, "commit", "-q", "-m", "user only");
    const userOnly = (await git(repo, "rev-parse", "HEAD")).output.trim();
    writeState(dir, { good: userOnly });
    await writeFile(join(wt, "agent.txt"), "agent 2\n");
    const both = await selfCommit(runCommand, wt, dir, "agent again");
    assert.equal((await runCommand("git", ["merge-base", "--is-ancestor", userOnly, both.sha], wt)).code, 0);
    // A conflict with the running version leaves markers for the agent; its next call commits the resolution and deploys.
    await writeFile(join(repo, "a.txt"), "user side\n");
    await git(repo, "commit", "-q", "-am", "user edits a");
    const userA = (await git(repo, "rev-parse", "HEAD")).output.trim();
    writeState(dir, { good: userA });
    await writeFile(join(wt, "a.txt"), "agent side\n");
    await assert.rejects(selfCommit(runCommand, wt, dir, "conflicting"), /a\.txt/);
    assert.match(await readFile(join(wt, "a.txt"), "utf8"), /<<<<<<<.*>>>>>>>/s);
    // Asked again with the markers still there, it refuses instead of committing them.
    await assert.rejects(selfCommit(runCommand, wt, dir, "too early"), /markers are still in a\.txt/);
    // A restart finds the same conflict on a clean worktree: the worktree stays usable, without a half-made merge.
    await git(wt, "merge", "--abort");
    await ensureThreadWorktree(runCommand, repo, dir, "t1");
    assert.deepEqual([(await git(wt, "status", "--porcelain")).output.trim(), await readFile(join(wt, "a.txt"), "utf8")], ["", "agent side\n"]);
    await assert.rejects(selfCommit(runCommand, wt, dir, "conflicting again"), /a\.txt/);
    await writeFile(join(wt, "a.txt"), "both sides\n");
    const resolved = await selfCommit(runCommand, wt, dir, "resolved");
    assert.equal((await runCommand("git", ["merge-base", "--is-ancestor", userA, resolved.sha], wt)).code, 0);
  }
  passed = true;
} finally {
  await finish(passed);
}
