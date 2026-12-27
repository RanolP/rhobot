// Checks: a self_deploy after a refused one. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCommand } from "../../src/supervisor/releases.ts";
import { ensureThreadWorktree, selfCommit, selfCommitClean, selfDiscard } from "../../src/supervisor/self.ts";
import { writeState } from "../../src/supervisor/state.ts";
import { gitAt as git, sourceRepo } from "../check-git.ts";
import { finish, tmp as dir } from "../check-light.ts";

let passed = false;
try {
  {
    const repo = join(dir, "repo");
    const next = { sha: sourceRepo(repo, { "a.txt": "one\n" }) };
    const wt = await ensureThreadWorktree(runCommand, repo, dir, "t1");
    // Regression caught: a deploy the gate refused left its commit in the branch, and no later self_deploy could drop it
    // (the agent cannot rewrite git). With nothing waiting, the next self_deploy squashes the undeployed history onto good.
    {
      writeState(dir, { good: next.sha });
      await writeFile(join(wt, "leak.txt"), "private\n");
      const refused = await selfCommit(runCommand, wt, dir, "refused try");
      await writeFile(join(wt, "leak.txt"), "clean\n");
      const retried = await selfCommit(runCommand, wt, dir, "clean retry", { squash: true });
      assert.equal(retried.committed, true);
      assert.notEqual((await runCommand("git", ["merge-base", "--is-ancestor", refused.sha, retried.sha], wt)).code, 0);
      assert.equal((await git(wt, "rev-parse", `${retried.sha}^`)).output.trim(), next.sha);
      assert.equal((await readFile(join(wt, "leak.txt"), "utf8")), "clean\n");
      // A retry with no new edit still drops the refused commit; with nothing past good, nothing is committed.
      await writeFile(join(wt, "leak2.txt"), "x\n");
      const refused2 = await selfCommit(runCommand, wt, dir, "refused again");
      const same = await selfCommit(runCommand, wt, dir, "retry as is", { squash: true });
      assert.notEqual((await runCommand("git", ["merge-base", "--is-ancestor", refused2.sha, same.sha], wt)).code, 0);
      assert.equal((await git(wt, "rev-parse", `${same.sha}^`)).output.trim(), next.sha);
      await selfDiscard(runCommand, wt, next.sha);
      assert.equal((await selfCommit(runCommand, wt, dir, "nothing", { squash: true })).committed, false);
      // Regression caught: the gate's guard ran only after the approval, so a conversation id in a check file cost the user a
      // second one. It refuses before asking, and takes back only its own commit: the layer waiting below stays as it was.
      await writeFile(join(wt, "layer.txt"), "fine\n");
      const below = await selfCommitClean(runCommand, process.execPath, wt, dir, "layer below");
      await writeFile(join(wt, "leak.txt"), `eve${"nt"} ${"0123" + "abcd"}\n`);
      await assert.rejects(selfCommitClean(runCommand, process.execPath, wt, dir, "leaks"), /nobody was asked[\s\S]*leak\.txt: conversation event\/thread id/);
      assert.deepEqual([(await git(wt, "rev-parse", "HEAD")).output.trim(), (await git(wt, "status", "--porcelain")).output.trim()], [below.sha, "?? leak.txt"]);
      await writeFile(join(wt, "leak.txt"), "cleaned\n");
      const above = await selfCommitClean(runCommand, process.execPath, wt, dir, "leaks no more");
      assert.equal((await git(wt, "rev-parse", `${above.sha}^`)).output.trim(), below.sha);
    }
  }
  passed = true;
} finally {
  await finish(passed);
}
