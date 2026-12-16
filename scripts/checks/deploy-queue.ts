// Checks: deploy-queue. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCommand } from "../../src/supervisor/releases.ts";
import { deliverOutcomes, readDeployHistory, readDeployQueue, writeDeployRequest, writeOutcome, writeState, type DeployOutcome } from "../../src/supervisor/state.ts";
import { coalesceQueue } from "../../src/supervisor/batch.ts";
import { tmp, finish } from "./fixture.ts";

let passed = false;
try {
  // bq. Deploy queue as a merge queue: queued requests merge onto the queue tip (good + those ahead) at once; a conflict
  // with one ahead fails right away as stale-base, the rest go as one batch request whose outcome reaches each member.
  {
    const dir = await mkdtemp(join(tmp, "bq-"));
    const repo = join(dir, "repo");
    await mkdir(repo);
    const git = (...args: string[]) => runCommand("git", ["-c", "commit.gpgsign=false", "-c", "user.name=u", "-c", "user.email=u@l", ...args], repo);
    await git("init", "-q", "-b", "main");
    await writeFile(join(repo, "a.txt"), "one\n");
    await git("add", "-A");
    await git("commit", "-q", "-m", "base");
    const good = (await git("rev-parse", "HEAD")).output.trim();
    const branch = async (name: string, file: string, text: string) => {
      await git("checkout", "-q", "-b", name, good);
      await writeFile(join(repo, file), text);
      await git("add", "-A");
      await git("commit", "-q", "-m", name);
      return (await git("rev-parse", "HEAD")).output.trim();
    };
    const x = await branch("x", "x.txt", "x\n");
    const y = await branch("y", "a.txt", "y\n");
    const z = await branch("z", "a.txt", "z\n"); // conflicts with y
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
    for (const sha of [good, x, y]) assert.equal((await runCommand("git", ["merge-base", "--is-ancestor", sha, batch.sha], repo)).code, 0);
    // A later approval behind the batch joins it (flattened), keeping the members.
    const w = await branch("w", "w.txt", "w\n");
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

  passed = true;
} finally {
  await finish(passed);
}
