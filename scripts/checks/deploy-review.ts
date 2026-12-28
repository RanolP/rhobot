// Checks: the AI review of a deploy: what its reviewer reads, and that no restart loses a review or an answered approval. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { keepIn } from "../../src/durable/kept.ts";
import { HeldApprovals } from "../../src/supervisor/held-approvals.ts";
import { DeployReviewLog, unreviewedDeploys } from "../../src/supervisor/review-log.ts";
import { claudeDeployReviewer } from "../../src/supervisor/reviewer.ts";
import { runCommand, WHOLE_DIFF } from "../../src/supervisor/run.ts";
import { readDeployQueue, stagePendingDeploy } from "../../src/supervisor/state.ts";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  // Regression caught: the deploy reviewer's diff went through the runner's 20,000-character tail, so a longer diff lost its
  // first files with no mark and the review could only fail. The reviewer must ask for the whole diff.
  {
    const start = async (keep?: number) => (await runCommand("/bin/sh", ["-c", "printf 'HEAD%030000d' 0"], tmp, keep)).output.slice(0, 4);
    assert.deepEqual(await Promise.all([start(), start(WHOLE_DIFF)]), ["0000", "HEAD"]);
    const keeps: (number | undefined)[] = [];
    await claudeDeployReviewer({ oauthToken: "" })(async (_command, args, _cwd, keep) => (args[0] === "diff" && keeps.push(keep), { code: 1, output: "" }), tmp, "a", "b");
    assert.deepEqual(keeps, [WHOLE_DIFF]);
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
