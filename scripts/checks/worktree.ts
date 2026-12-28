// Checks: a thread's own worktree of rhobot's source and its node_modules. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { releaseDir } from "../../src/supervisor/releases.ts";
import { runCommand } from "../../src/supervisor/run.ts";
import { writeState } from "../../src/supervisor/state.ts";
import { ensureThreadWorktree, removeThreadWorktree } from "../../src/supervisor/thread-worktree.ts";
import { forkBeforeWrite } from "../../src/supervisor/fork-modules.ts";
import { commitAll, rev, sourceRepo } from "../check-repo.ts";
import { gitAt as git } from "../check-git.ts";
import { finish, tmp, together } from "../check-light.ts";

const DEP = join("node_modules", "dep", "index.js");
const read = (...path: string[]) => readFileSync(join(...path), "utf8");
const linked = (worktree: string) => lstatSync(join(worktree, "node_modules")).isSymbolicLink();

/** A repository whose good release has dependencies installed, which new worktrees link to. */
function source(name: string) {
  const dir = join(tmp, name);
  const repo = join(dir, "repo");
  const good = sourceRepo(repo, { "a.txt": "one\n" });
  const release = releaseDir(dir, good);
  mkdirSync(join(release, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(release, DEP), "shared\n");
  writeState(dir, { good });
  return {
    dir, repo, release,
    ensure: (id: string) => ensureThreadWorktree(runCommand, repo, dir, id),
    /** A new good release, with a dependency added since. */
    next: () => {
      const sha = commitAll(repo, "next", { "a.txt": "one\n", "b.txt": "two\n" });
      mkdirSync(join(releaseDir(dir, sha), "node_modules", "newdep"), { recursive: true });
      writeState(dir, { good: sha });
      return releaseDir(dir, sha);
    },
  };
}

let passed = false;
try {
  await together(apart, follows, forks);
  passed = true;
} finally {
  await finish(passed);
}

/** Regression caught: threads share one self worktree (an edit or commit in one shows up in another), or archiving leaves the worktree or branch behind. */
async function apart(): Promise<void> {
  const { dir, repo, release, ensure } = source("apart");
  const a = await ensure("ta");
  const b = await ensure("tb");
  assert.notEqual(a, b);
  for (const [path, id] of [[a, "ta"], [b, "tb"]] as const) assert.equal((await git(path, "rev-parse", "--abbrev-ref", "HEAD")).output.trim(), `rhobot/thread/${id}`);
  commitAll(a, "a only", { "a.txt": "one\n", "only-a.txt": "a\n" });
  assert.equal(existsSync(join(b, "only-a.txt")), false);
  // Asking again returns the same worktree, keeping the agent's commit.
  assert.equal(await ensure("ta"), a);
  assert.equal(existsSync(join(a, "only-a.txt")), true);
  // The link is not part of the thread's changes.
  assert.equal((await git(a, "status", "--porcelain")).output.trim(), "");
  // Archive removes the worktree and the branch, and leaves the shared release alone.
  assert.ok(rev(repo, "refs/heads/rhobot/thread/tb"));
  await removeThreadWorktree(runCommand, repo, dir, "tb");
  assert.deepEqual([existsSync(b), rev(repo, "refs/heads/rhobot/thread/tb"), existsSync(a)], [false, undefined, true]);
  assert.equal(read(release, DEP), "shared\n");
}

/** A new good release: a shared link follows it on the next ensure, so self_check's typecheck sees the new dependencies. */
async function follows(): Promise<void> {
  const { ensure, next } = source("follows");
  const path = await ensure("tb");
  assert.deepEqual([linked(path), read(path, DEP)], [true, "shared\n"]);
  next();
  await ensure("tb");
  assert.equal(existsSync(join(path, "node_modules", "newdep")), true);
}

/** Regression caught: node_modules is a private copy from the start, or stays a link after a write under it (the write then lands in the shared release). */
async function forks(): Promise<void> {
  const { release, ensure, next } = source("forks");
  const path = await ensure("ta");
  await forkBeforeWrite(runCommand, path, join(path, "package.json")); // not under node_modules: stays shared
  assert.equal(linked(path), true);
  await forkBeforeWrite(runCommand, path, join(path, DEP));
  assert.equal(linked(path), false);
  writeFileSync(join(path, DEP), "patched\n");
  assert.equal(read(release, DEP), "shared\n");
  // The private directory stays the thread's own when a new release is good.
  const release2 = next();
  await ensure("ta");
  assert.deepEqual([linked(path), read(path, DEP)], [false, "patched\n"]);
  // The fork outlives its reason once the thread's package.json matches good's again (the dependency change shipped):
  // that private copy is an old install, missing what good added, so it goes back to the shared link.
  writeFileSync(join(path, "package.json"), '{"deps":"mine"}\n');
  writeFileSync(join(release2, "package.json"), '{"deps":"good"}\n');
  await ensure("ta");
  assert.equal(linked(path), false);
  writeFileSync(join(path, "package.json"), '{"deps":"good"}\n');
  await ensure("ta");
  assert.deepEqual([linked(path), existsSync(join(path, "node_modules", "newdep"))], [true, true]);
}
