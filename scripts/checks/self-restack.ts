// Checks: a discarded middle layer of a stack. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCommand } from "../../src/supervisor/releases.ts";
import { ensureThreadWorktree, isAncestor, removeThreadWorktree, selfCommit, selfRestack } from "../../src/supervisor/self.ts";
import { pendingLayers, resolvePendingDeploy, restagePendingDeploy, stagePendingDeploy } from "../../src/supervisor/state.ts";
import { gitAt as git, sourceRepo } from "../check-git.ts";
import { finish, tmp as dir } from "../check-light.ts";

let passed = false;
try {
  {
    const repo = join(dir, "repo");
    sourceRepo(repo, { "a.txt": "one\n" });
    // Stacked deploys restack like stacked PRs: discarding a middle layer drops only its commits; the layers above are replayed
    // onto its base, uncommitted edits survive, and the stack keeps its order by base links even when a restage moves mtimes.
    {
      const sw = await ensureThreadWorktree(runCommand, repo, dir, "t2");
      const layer = async (file: string) => {
        await writeFile(join(sw, file), `${file}\n`);
        return (await selfCommit(runCommand, sw, dir, file)).sha;
      };
      const l1 = await layer("l1.txt");
      const l2 = await layer("l2.txt");
      const l3 = await layer("l3.txt");
      await writeFile(join(sw, "wip.txt"), "wip\n");
      const shas = await selfRestack(runCommand, sw, { base: l1, sha: l2 }, [l3]);
      assert.equal(shas?.length, 1);
      assert.equal(await isAncestor(runCommand, sw, l1, shas![0]!), true);
      assert.equal(await isAncestor(runCommand, sw, l2, shas![0]!), false);
      assert.equal((await git(sw, "rev-parse", "HEAD")).output.trim(), shas![0]);
      assert.equal((await git(sw, "rev-parse", "--abbrev-ref", "HEAD")).output.trim(), "rhobot/thread/t2");
      assert.deepEqual([existsSync(join(sw, "l1.txt")), existsSync(join(sw, "l2.txt")), existsSync(join(sw, "l3.txt")), existsSync(join(sw, "wip.txt"))], [true, false, true, true]);
      stagePendingDeploy(dir, "s1", { sha: l1, reason: "1", threadId: "S" });
      stagePendingDeploy(dir, "s2", { sha: l2, reason: "2", threadId: "S", base: l1 });
      stagePendingDeploy(dir, "s3", { sha: l3, reason: "3", threadId: "S", base: l2 });
      await new Promise((r) => setTimeout(r, 20));
      restagePendingDeploy(dir, "s1", { sha: l1 });
      assert.deepEqual(pendingLayers(dir, "S").map((p) => p.id), ["s1", "s2", "s3"]);
      for (const id of ["s1", "s2", "s3"]) resolvePendingDeploy(dir, id, false);
      await removeThreadWorktree(runCommand, repo, dir, "t2");
    }
  }
  passed = true;
} finally {
  await finish(passed);
}
