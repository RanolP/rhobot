// Checks: what waits in the deploy queue or for an approval when the running version moves and conflicts with some of it. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { bounceConflicts, coalesceQueue } from "../../src/supervisor/batch.ts";
import { runCommand } from "../../src/supervisor/run.ts";
import { deliverOutcomes, pendingLayers, readDeployQueue, resolvePendingDeploy, stagePendingDeploy, takeRequests, writeDeployRequest, writeOutcome, writeState, type DeployOutcome } from "../../src/supervisor/state.ts";
import { finish, tmp, together } from "../check-light.ts";
import { carries, putCommit, sourceRepo } from "../check-repo.ts";

let passed = false;
try {
  // Regression caught: the deploy ahead went good and conflicted with one member of the waiting batch, and every member then
  // deployed alone (a gate and a restart each). Only the conflicting one leaves; the rest go as one batch on the new good.
  const batched = async () => {
    const dir = await mkdtemp(join(tmp, "bs-"));
    const repo = join(dir, "repo");
    const good = sourceRepo(repo, { "a.txt": "one\n" });
    const shas = { x: { "x.txt": "x\n" }, y: { "a.txt": "y\n" }, w: { "w.txt": "w\n" } };
    writeState(dir, { good });
    for (const [name, files] of Object.entries(shas)) {
      writeDeployRequest(dir, { sha: putCommit(repo, name, { "a.txt": "one\n", ...files }, good), reason: name, threadId: `T-${name}`, id: `r${name}` });
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const coalesce = () => coalesceQueue(runCommand, repo, dir, (m) => assert.fail(m));
    const queued = () => readDeployQueue(dir).filter((q) => q.box === "requests");
    await coalesce();
    const batch = queued()[0]!;
    assert.equal(batch.reason, "batch: x · y · w");
    const moved = putCommit(repo, "moved", { "a.txt": "ahead\n" }, good);
    writeState(dir, { good: moved });
    takeRequests(dir, assert.fail); // the supervisor claimed the batch
    writeOutcome(dir, { result: "failed", sha: batch.sha, id: batch.id, stage: "stale-base", reason: "does not merge" });
    const events: (string | undefined)[][] = [];
    const deliver = () => deliverOutcomes(dir, (e) => ({ id: `ev${events.push([e.type, e.threadId, e.payload.stage])}` }), () => true, () => {});
    assert.equal(deliver(), true);
    await coalesce();
    assert.deepEqual(queued().map((q) => q.reason), ["batch: x · w"]);
    assert.ok(carries(repo, queued()[0]!.sha, moved));
    assert.equal(deliver(), false);
    assert.deepEqual(events, [["deploy.failed", "T-y", "stale-base"]]);
  };

  // Waiting approvals against a good version that moved: a conflicting layer goes back to its thread before anyone approves
  // it, with the layers above; what still merges keeps waiting, and a conflict a higher layer resolved closes into that one.
  const waiting = async () => {
    const dir = await mkdtemp(join(tmp, "bc-"));
    const repo = join(dir, "repo");
    const base = sourceRepo(repo, { "a.txt": "one\n" });
    const l1 = putCommit(repo, "l1", { "a.txt": "one\n", "x.txt": "x\n" }, base);
    const l2 = putCommit(repo, "l2", { "a.txt": "agent\n", "x.txt": "x\n" }, l1);
    const l3 = putCommit(repo, "l3", { "a.txt": "agent\n", "x.txt": "x\n", "y.txt": "y\n" }, l2);
    const good = putCommit(repo, "good", { "a.txt": "user\n" }, base);
    const l4 = putCommit(repo, "l4", { "a.txt": "agent\n", "x.txt": "x\n", "y.txt": "y\n" }, l3, good);
    const layers = (threadId: string, shas: string[]) => shas.forEach((sha, i) => stagePendingDeploy(dir, `${threadId}-${i + 1}`, { sha, reason: `L${i + 1}`, threadId, ...(i === 0 ? {} : { base: shas[i - 1]! }) }));
    layers("T1", [l1, l2, l3]);
    layers("T2", [l1, l2, l3, l4]);
    const bounce = () => bounceConflicts(runCommand, repo, dir, (id) => void resolvePendingDeploy(dir, id, false, "superseded"));
    writeState(dir, { good: base });
    assert.deepEqual(await bounce(), []);
    writeState(dir, { good });
    assert.deepEqual(await bounce(), ["T1-2", "T1-3"]);
    assert.deepEqual(pendingLayers(dir, "T1").map((l) => l.id), ["T1-1"]);
    assert.deepEqual(pendingLayers(dir, "T2").map((l) => [l.id, l.base]), [["T2-1", undefined], ["T2-4", l1]]);
    const events: { type: string; payload: DeployOutcome; threadId?: string }[] = [];
    deliverOutcomes(dir, (e) => ({ id: `ev${events.push(e)}` }), () => true, () => {});
    assert.deepEqual(events.map((e) => [e.type, e.threadId, e.payload.id, e.payload.stage]), [["deploy.failed", "T1", "T1-2", "stale-base"]]);
    assert.match(events[0]!.payload.reason ?? "", /"L2", "L3".*conflicts in a\.txt\)/);
    assert.deepEqual(await bounce(), [], "told once");
  };

  await together(batched, waiting);
  passed = true;
} finally {
  await finish(passed);
}
