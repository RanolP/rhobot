// Checks: a discarded self_deploy. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCommand } from "../../src/supervisor/run.ts";
import { selfDiscard } from "../../src/supervisor/self-restack.ts";
import { gitAt as git } from "../check-git.ts";
import { commitAll, rev, sourceRepo } from "../check-repo.ts";
import { finish, tmp as dir } from "../check-light.ts";

let passed = false;
try {
  // Regression caught: a discarded change, committed or not yet, rode along with the next approved deploy.
  {
    const wt = join(dir, "wt");
    const good = sourceRepo(wt, { "a.txt": "one\n" });
    commitAll(wt, "change A", { "a.txt": "one\n", "rejected.txt": "A\n" });
    writeFileSync(join(wt, "a.txt"), "edited\n");
    writeFileSync(join(wt, "loose.txt"), "uncommitted\n");
    await selfDiscard(runCommand, wt, good);
    assert.equal(rev(wt, "HEAD"), good);
    assert.deepEqual(readdirSync(wt).sort(), [".git", "a.txt"]);
    assert.equal((await git(wt, "status", "--porcelain")).output, "");
  }
  passed = true;
} finally {
  await finish(passed);
}
