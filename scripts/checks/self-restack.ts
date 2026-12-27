// Checks: a discarded middle layer of a stack. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCommand } from "../../src/supervisor/releases.ts";
import { ensureThreadWorktree, isAncestor, selfRestack } from "../../src/supervisor/self.ts";
import { pendingLayers, restagePendingDeploy, stagePendingDeploy } from "../../src/supervisor/state.ts";
import { commitAll, gitAt as git, rev, sourceRepo } from "../check-git.ts";
import { finish, tmp, together } from "../check-light.ts";

let passed = false;
try {
  await together(replays, order);
  passed = true;
} finally {
  await finish(passed);
}

/** Stacked deploys restack like stacked PRs: discarding a middle layer drops only its commits; the layers above are replayed onto its base, and uncommitted edits survive. */
async function replays(): Promise<void> {
  const repo = join(tmp, "repo");
  let files: Record<string, string> = { "a.txt": "one\n" };
  sourceRepo(repo, files);
  const sw = await ensureThreadWorktree(runCommand, repo, tmp, "t2");
  const [l1 = "", l2 = "", l3 = ""] = ["l1.txt", "l2.txt", "l3.txt"].map((file) => commitAll(sw, file, (files = { ...files, [file]: `${file}\n` })));
  writeFileSync(join(sw, "wip.txt"), "wip\n");
  const shas = await selfRestack(runCommand, sw, { base: l1, sha: l2 }, [l3]);
  assert.equal(shas?.length, 1);
  assert.deepEqual(await Promise.all([l1, l2].map((sha) => isAncestor(runCommand, sw, sha, shas![0]!))), [true, false]);
  assert.equal(rev(sw, "HEAD"), shas![0]);
  assert.equal((await git(sw, "rev-parse", "--abbrev-ref", "HEAD")).output.trim(), "rhobot/thread/t2");
  assert.deepEqual(["l1.txt", "l2.txt", "l3.txt", "wip.txt"].map((f) => existsSync(join(sw, f))), [true, false, true, true]);
}

/** The stack keeps its order by base links even when a restage moves mtimes. */
async function order(): Promise<void> {
  const dir = join(tmp, "order");
  const [l1, l2, l3] = ["1", "2", "3"].map((n) => n.repeat(40)) as [string, string, string];
  stagePendingDeploy(dir, "s1", { sha: l1, reason: "1", threadId: "S" });
  stagePendingDeploy(dir, "s2", { sha: l2, reason: "2", threadId: "S", base: l1 });
  stagePendingDeploy(dir, "s3", { sha: l3, reason: "3", threadId: "S", base: l2 });
  await new Promise((r) => setTimeout(r, 20));
  restagePendingDeploy(dir, "s1", { sha: l1 });
  assert.deepEqual(pendingLayers(dir, "S").map((p) => p.id), ["s1", "s2", "s3"]);
}
