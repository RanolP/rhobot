// Checks: a discarded self_deploy. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCommand } from "../../src/supervisor/releases.ts";
import { ensureThreadWorktree, selfCommit, selfDelta, selfDiscard } from "../../src/supervisor/self.ts";
import { writeState } from "../../src/supervisor/state.ts";
import { gitAt as git, sourceRepo } from "../check-git.ts";
import { finish, tmp as dir } from "../check-light.ts";

let passed = false;
try {
  {
    const repo = join(dir, "repo");
    const resolved = { sha: sourceRepo(repo, { "a.txt": "one\n" }) };
    const wt = await ensureThreadWorktree(runCommand, repo, dir, "t1");
    // Review F1: a discarded change must not ride along with the next approved deploy, and the approval shows every commit not yet running.
    writeState(dir, { good: resolved.sha });
    await writeFile(join(wt, "rejected.txt"), "A\n");
    const rejected = await selfCommit(runCommand, wt, dir, "change A");
    await writeFile(join(wt, "loose.txt"), "uncommitted\n");
    assert.match(await selfDelta(runCommand, wt, resolved.sha, rejected.sha), /change A[\s\S]*rejected\.txt/);
    await selfDiscard(runCommand, wt, resolved.sha);
    await writeFile(join(wt, "typo.txt"), "B\n");
    const next = await selfCommit(runCommand, wt, dir, "fix typo");
    assert.notEqual((await runCommand("git", ["merge-base", "--is-ancestor", rejected.sha, next.sha], wt)).code, 0);
    assert.deepEqual((await git(wt, "show", "--name-only", "--format=", next.sha)).output.trim().split("\n"), ["typo.txt"]);
  }
  passed = true;
} finally {
  await finish(passed);
}
