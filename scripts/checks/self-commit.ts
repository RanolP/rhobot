// Checks: what self_deploy commits. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCommand } from "../../src/supervisor/run.ts";
import { checkStamp, worktreeTree } from "../../src/supervisor/self-check.ts";
import { selfCommit } from "../../src/supervisor/self-commit.ts";
import { gitAt as git } from "../check-git.ts";
import { linkedCheckout, rev, sourceRepo } from "../check-repo.ts";
import { finish, tmp as dir } from "../check-light.ts";

let passed = false;
try {
  // bw. Regression caught: self_deploy commits signed or as the user, or touches the user's branch.
  {
    const repo = join(dir, "repo");
    // .tsbuildinfo is tracked by accident, as it once was: every typecheck rewrites it.
    const files = { "a.txt": "one\n", ".tsbuildinfo": "{}\n" };
    const base = sourceRepo(repo, files);
    const wt = join(dir, "wt");
    linkedCheckout(repo, wt, "work", base, files);
    await writeFile(join(wt, "a.txt"), "two\n");
    await writeFile(join(wt, ".tsbuildinfo"), "{\"rewritten\":true}\n");
    await writeFile(join(wt, "new.txt"), "untracked\n");
    const before = (await git(wt, "status", "--porcelain")).output;
    const tree = await worktreeTree(runCommand, wt);
    assert.equal((await git(wt, "status", "--porcelain")).output, before); // the real index is left alone
    const deployed = await selfCommit(runCommand, wt, dir, "self edit");
    assert.equal(deployed.committed, true);
    // The stamp on a deploy says whether self_check saw this very tree. Regression caught: a change edited after its check, or
    // never checked, passes for a checked one.
    const stamp = (last?: { tree: string; failed?: string }) => checkStamp(runCommand, wt, deployed.sha, last);
    assert.deepEqual(await Promise.all([stamp({ tree: tree! }), stamp({ tree: tree!, failed: "check" }), stamp({ tree: base }), stamp()]), ["passed", "failed", "stale", "none"]);
    // tsc's incremental state never rides a commit: a tracked copy made every thread's deploy conflict with the others'.
    const [names, said] = await Promise.all([git(wt, "ls-tree", "--name-only", deployed.sha), runCommand("git", ["log", "-1", "--format=%an <%ae> %G? %s", deployed.sha], wt)]);
    assert.deepEqual(names.output.trim().split("\n"), ["a.txt", "new.txt"]);
    assert.equal(said.output.trim(), "rhobot <rhobot@localhost> N self edit");
    assert.equal(rev(repo, "refs/heads/main"), base);
    assert.equal((await selfCommit(runCommand, wt, dir, "again")).committed, false);
  }
  passed = true;
} finally {
  await finish(passed);
}
