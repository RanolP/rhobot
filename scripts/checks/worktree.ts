// Checks: a thread's own worktree of rhobot's source and its node_modules. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { existsSync, lstatSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { releaseDir, runCommand } from "../../src/supervisor/releases.ts";
import { writeState } from "../../src/supervisor/state.ts";
import { ensureThreadWorktree, forkBeforeWrite, removeThreadWorktree, selfCommit } from "../../src/supervisor/self.ts";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  // bx. Regression caught: threads share one self worktree (an edit or commit in one shows up in another); node_modules is a
  // private copy from the start, or stays a link after a write under it (the write then lands in the shared release);
  // archiving leaves the worktree or branch behind.
  {
    const dir = await mkdtemp(join(tmp, "bx-"));
    const repo = join(dir, "repo");
    await mkdir(repo);
    const git = (cwd: string, ...args: string[]) => runCommand("git", ["-c", "commit.gpgsign=false", "-c", "user.name=user", "-c", "user.email=user@localhost", ...args], cwd);
    await git(repo, "init", "-q", "-b", "main");
    await writeFile(join(repo, "a.txt"), "one\n");
    await git(repo, "add", "-A");
    await git(repo, "commit", "-q", "-m", "base");
    const good = (await git(repo, "rev-parse", "HEAD")).output.trim();
    // A good release with installed dependencies, which new worktrees link to.
    const shared = join(releaseDir(dir, good), "node_modules");
    await mkdir(join(shared, "dep"), { recursive: true });
    await writeFile(join(shared, "dep", "index.js"), "shared\n");
    writeState(dir, { good });

    const a = await ensureThreadWorktree(runCommand, repo, dir, "ta");
    const b = await ensureThreadWorktree(runCommand, repo, dir, "tb");
    assert.notEqual(a, b);
    assert.equal((await git(a, "rev-parse", "--abbrev-ref", "HEAD")).output.trim(), "rhobot/thread/ta");
    assert.equal((await git(b, "rev-parse", "--abbrev-ref", "HEAD")).output.trim(), "rhobot/thread/tb");
    await writeFile(join(a, "only-a.txt"), "a\n");
    await selfCommit(runCommand, a, dir, "a only");
    assert.equal(existsSync(join(b, "only-a.txt")), false);
    assert.equal((await git(repo, "branch", "--list", "rhobot/thread/tb")).output.includes("rhobot/thread/tb"), true);
    // Asking again returns the same worktree, keeping the agent's commit.
    assert.equal(await ensureThreadWorktree(runCommand, repo, dir, "ta"), a);
    assert.equal(existsSync(join(a, "only-a.txt")), true);
    // The link is not part of the thread's changes.
    assert.equal((await git(a, "status", "--porcelain")).output.trim(), "");

    // node_modules: a link to the release until a write under it, then a private real directory; the shared release is untouched.
    assert.equal(lstatSync(join(a, "node_modules")).isSymbolicLink(), true);
    assert.equal(await readFile(join(a, "node_modules", "dep", "index.js"), "utf8"), "shared\n");
    await forkBeforeWrite(runCommand, a, join(a, "package.json")); // not under node_modules: stays shared
    assert.equal(lstatSync(join(a, "node_modules")).isSymbolicLink(), true);
    await forkBeforeWrite(runCommand, a, join(a, "node_modules", "dep", "index.js"));
    assert.equal(lstatSync(join(a, "node_modules")).isSymbolicLink(), false);
    await writeFile(join(a, "node_modules", "dep", "index.js"), "patched\n");
    assert.equal(await readFile(join(shared, "dep", "index.js"), "utf8"), "shared\n");
    assert.equal(lstatSync(join(b, "node_modules")).isSymbolicLink(), true);

    // A new good release (dependencies added since): a shared link follows it on the next ensure, so self_check's typecheck
    // sees the new dependencies; a forked private directory stays the thread's own.
    await writeFile(join(repo, "b.txt"), "two\n");
    await git(repo, "add", "-A");
    await git(repo, "commit", "-q", "-m", "next");
    const good2 = (await git(repo, "rev-parse", "HEAD")).output.trim();
    const shared2 = join(releaseDir(dir, good2), "node_modules");
    await mkdir(join(shared2, "newdep"), { recursive: true });
    writeState(dir, { good: good2 });
    await ensureThreadWorktree(runCommand, repo, dir, "tb");
    assert.equal(existsSync(join(b, "node_modules", "newdep")), true);
    await ensureThreadWorktree(runCommand, repo, dir, "ta");
    assert.equal(lstatSync(join(a, "node_modules")).isSymbolicLink(), false);
    assert.equal(await readFile(join(a, "node_modules", "dep", "index.js"), "utf8"), "patched\n");
    // The fork outlives its reason once the thread's package.json matches good's again (the dependency change shipped):
    // that private copy is an old install, missing what good added, so it goes back to the shared link.
    await writeFile(join(a, "package.json"), '{"deps":"mine"}\n');
    await writeFile(join(releaseDir(dir, good2), "package.json"), '{"deps":"good"}\n');
    await ensureThreadWorktree(runCommand, repo, dir, "ta");
    assert.equal(lstatSync(join(a, "node_modules")).isSymbolicLink(), false);
    await writeFile(join(a, "package.json"), '{"deps":"good"}\n');
    await ensureThreadWorktree(runCommand, repo, dir, "ta");
    assert.equal(lstatSync(join(a, "node_modules")).isSymbolicLink(), true);
    assert.equal(existsSync(join(a, "node_modules", "newdep")), true);

    // Archive removes the worktree and the branch, and leaves the shared release alone.
    await removeThreadWorktree(runCommand, repo, dir, "tb");
    assert.equal(existsSync(b), false);
    assert.equal((await git(repo, "branch", "--list", "rhobot/thread/tb")).output.trim(), "");
    assert.equal(await readFile(join(shared, "dep", "index.js"), "utf8"), "shared\n");
    assert.equal(existsSync(a), true);
  }
  passed = true;
} finally {
  await finish(passed);
}
