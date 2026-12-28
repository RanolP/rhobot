// Checks: deploy-queue. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { runCommand, WHOLE_DIFF } from "../../src/supervisor/run.ts";
import { claudeDeployReviewer } from "../../src/supervisor/reviewer.ts";
import { deliverOutcomes, pendingLayers, readDeployHistory, readDeployQueue, resolvePendingDeploy, stagePendingDeploy, takeRequests, writeDeployRequest, writeOutcome, writeState, type DeployOutcome } from "../../src/supervisor/state.ts";
import { bounceConflicts, coalesceQueue } from "../../src/supervisor/batch.ts";
import { DeployReviewLog, unreviewedDeploys } from "../../src/supervisor/review-log.ts";
import { HeldApprovals } from "../../src/supervisor/held-approvals.ts";
import { keepIn } from "../../src/durable/kept.ts";
import { carries, putCommit, sourceRepo } from "../check-repo.ts";
import { tmp, finish } from "../check-light.ts";

let passed = false;
try {
  // Regression caught: the deploy reviewer's diff went through the runner's 20,000-character tail, so a longer diff lost its
  // first files with no mark and the review could only fail. The reviewer must ask for the whole diff.
  {
    const print = ["-e", "process.stdout.write('HEAD' + 'x'.repeat(30000))"];
    const start = async (keep?: number) => (await runCommand(process.execPath, print, tmp, keep)).output.slice(0, 4);
    assert.deepEqual([await start(), await start(WHOLE_DIFF)], ["xxxx", "HEAD"]);
    const keeps: (number | undefined)[] = [];
    await claudeDeployReviewer({ oauthToken: "" })(async (_command, args, _cwd, keep) => (args[0] === "diff" && keeps.push(keep), { code: 1, output: "" }), tmp, "a", "b");
    assert.deepEqual(keeps, [WHOLE_DIFF]);
  }

  // bq. Deploy queue as a merge queue: queued requests merge onto the queue tip (good + those ahead) at once; a conflict
  // with one ahead fails right away as stale-base, the rest go as one batch request whose outcome reaches each member.
  {
    const dir = await mkdtemp(join(tmp, "bq-"));
    const repo = join(dir, "repo");
    const good = sourceRepo(repo, { "a.txt": "one\n" });
    const branch = (name: string, file: string, text: string) => putCommit(repo, name, { "a.txt": "one\n", [file]: text }, good);
    const x = branch("x", "x.txt", "x\n");
    const y = branch("y", "a.txt", "y\n");
    const z = branch("z", "a.txt", "z\n"); // conflicts with y
    writeState(dir, { good });
    const tick = () => new Promise((resolve) => setTimeout(resolve, 5)); // queue files sort by their millisecond
    writeDeployRequest(dir, { sha: x, reason: "X", threadId: "T1", id: "rx" });
    await tick();
    writeDeployRequest(dir, { sha: y, reason: "Y", threadId: "T2", id: "ry" });
    await tick();
    writeDeployRequest(dir, { sha: z, reason: "Z", threadId: "T3", id: "rz" });
    await coalesceQueue(runCommand, repo, dir, (m) => assert.fail(m));
    const queued = readDeployQueue(dir).filter((q) => q.box === "requests");
    assert.equal(queued.length, 1);
    const batch = queued[0]!;
    assert.ok(batch.id.startsWith("batch-") && batch.reason === "batch: X · Y", JSON.stringify(batch));
    assert.deepEqual([good, x, y].map((sha) => carries(repo, batch.sha, sha)), [true, true, true]);
    // A later approval behind the batch joins it (flattened), keeping the members.
    const w = branch("w", "w.txt", "w\n");
    await tick();
    writeDeployRequest(dir, { sha: w, reason: "W", threadId: "T4", id: "rw" });
    await coalesceQueue(runCommand, repo, dir, (m) => assert.fail(m));
    const again = readDeployQueue(dir).filter((q) => q.box === "requests");
    assert.deepEqual([again.length, again[0]?.reason], [1, "batch: X · Y · W"]);
    const events: { type: string; payload: DeployOutcome; threadId?: string }[] = [];
    const deliver = () => deliverOutcomes(dir, (e) => ({ id: `ev${events.push(e)}` }), () => true, () => {});
    deliver();
    assert.deepEqual(events.map((e) => [e.type, e.threadId, e.payload.stage]), [["deploy.failed", "T3", "stale-base"]]);
    writeOutcome(dir, { result: "ok", sha: again[0]!.sha, id: again[0]!.id });
    deliver();
    assert.deepEqual(events.slice(1).map((e) => [e.type, e.threadId, e.payload.id]), [["deploy.succeeded", "T1", "rx"], ["deploy.succeeded", "T2", "ry"], ["deploy.succeeded", "T4", "rw"]]);
    const rows = new Map(readDeployHistory(dir).map((r) => [r.id, r.status]));
    assert.deepEqual([rows.get("rx"), rows.get("rw"), rows.get("rz")], ["succeeded", "succeeded", "failed"]);
    // A failed batch fails no member: each retries alone (solo) and is never batched again, so only the culprit hears.
    writeOutcome(dir, { result: "failed", sha: again[0]!.sha, id: again[0]!.id, stage: "check", reason: "boom" });
    deliver();
    assert.equal(events.length, 4, "a failed batch sends no deploy.failed to its members");
    await coalesceQueue(runCommand, repo, dir, (m) => assert.fail(m));
    const solos = readDeployQueue(dir).filter((q) => q.box === "requests" && q.solo === true);
    assert.deepEqual(solos.map((q) => q.id).sort(), ["rw", "rx", "ry"], "each member queued alone, not re-batched");
    // A waiting rollback keeps the queue as it is.
    writeDeployRequest(dir, { sha: good, reason: "back", rollback: true, id: "rb" });
    await tick();
    writeDeployRequest(dir, { sha: x, reason: "X2", id: "rx2" });
    await coalesceQueue(runCommand, repo, dir, (m) => assert.fail(m));
    assert.deepEqual(readDeployQueue(dir).filter((q) => q.box === "requests" && q.solo !== true).map((q) => q.id), [again[0]!.id, "rb", "rx2"]);
  }

  // Regression caught: the deploy ahead went good and conflicted with one member of the waiting batch, and every member then
  // deployed alone (a gate and a restart each). Only the conflicting one leaves; the rest go as one batch on the new good.
  {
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
  }

  // Waiting approvals against a good version that moved: a conflicting layer goes back to its thread before anyone approves
  // it, with the layers above; what still merges keeps waiting, and a conflict a higher layer resolved closes into that one.
  {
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
  }

  // An AI review a restart cut short is found again: held, no verdict on record, none running.
  {
    const dir = await mkdtemp(join(tmp, "rr-"));
    for (const id of ["lost", "judged", "running", "users"]) stagePendingDeploy(dir, id, { sha: id, reason: id, threadId: "T1" });
    const log = new DeployReviewLog(join(dir, "reviews.jsonl"));
    log.record({ id: "judged", sha: "judged", threadId: "T1", round: 1, safe: false, confidence: 8, findings: 1, outcome: "to-agent", rebuttal: false });
    const requests = [...["lost", "judged", "running"].map((id) => ({ id, held: true as const })), { id: "users" }];
    assert.deepEqual(unreviewedDeploys(readDeployQueue(dir), requests, log.reviewed(), new Set(["running"])).map((item) => item.id), ["lost"]);
  }

  // Regression caught: an AI review approved a layer while its process was already draining (after flush), the settle timer died
  // with the process, and the answered approval waited forever. The next process takes it up.
  {
    const dir = await mkdtemp(join(tmp, "ha-"));
    const released: [string, string[]][] = [];
    const start = (settleMs: number) => new HeldApprovals({ kept: keepIn(dir)("held-approvals"), settleMs, release: (threadId, ids) => released.push([threadId, [...ids]]) });
    const draining = start(100_000);
    draining.hold("T1", "a");
    draining.flush();
    assert.deepEqual(released.splice(0), [["T1", ["a"]]]);
    draining.hold("T2", "b");
    draining.hold("T2", "c");
    assert.deepEqual(released, [], "held until it settles");
    const next = start(10);
    assert.deepEqual(next.resume(), ["T2"]);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(released.splice(0), [["T2", ["b", "c"]]]);
    assert.deepEqual(start(10).resume(), [], "released once");
  }

  passed = true;
} finally {
  await finish(passed);
}
