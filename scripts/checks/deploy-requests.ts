// Checks: deploy approvals, from asked to queued. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { Requests } from "../../src/requests/requests.ts";
import { closeSupersededDeploys, readDeployHistory, readDeployQueue, recordDeploy, resolvePendingDeploy, stagePendingDeploy, takeRequests } from "../../src/supervisor/state.ts";
import { finish, tmp as dir } from "../check-light.ts";

let passed = false;
try {
  {
    const deployed = { sha: "a".repeat(40) };
    // A newer approval closes the thread's older self-deploy approvals (and drops their staged files); other threads and plain requests stay.
    const rq = new Requests(join(dir, "requests.jsonl"), () => {});
    const oldApproval = rq.open("T9", "decision", "deploy old?", ["deploy", "discard"]);
    const otherThread = rq.open("T8", "decision", "deploy other?", ["deploy", "discard"]);
    const plain = rq.open("T9", "input", "which color?");
    const newApproval = rq.open("T9", "decision", "deploy new?", ["deploy", "discard"]);
    for (const r of [oldApproval, otherThread, newApproval]) stagePendingDeploy(dir, r.id, { sha: deployed.sha, reason: "x", threadId: r.threadId });
    closeSupersededDeploys(dir, rq, "T9", newApproval.id);
    assert.deepEqual(rq.all().map((r) => r.id).sort(), [otherThread.id, plain.id, newApproval.id].sort());
    assert.equal(resolvePendingDeploy(dir, oldApproval.id, false), undefined);
    assert.equal(resolvePendingDeploy(dir, otherThread.id, false)?.sha, deployed.sha);
    // A closed request stays closed after the store is rebuilt from its file.
    rq.stop();
    const rq2 = new Requests(join(dir, "requests.jsonl"), () => {});
    assert.deepEqual(rq2.all().map((r) => r.id).sort(), [otherThread.id, plain.id, newApproval.id].sort());
    assert.equal(rq2.close(oldApproval.id), false);
    rq2.stop();
    // Nothing reaches the supervisor until the user approves: a discard drops it, a deploy queues it with its thread.
    stagePendingDeploy(dir, "r1", { sha: deployed.sha, reason: "self edit", threadId: "T9" });
    stagePendingDeploy(dir, "r2", { sha: deployed.sha, reason: "self edit", threadId: "T9" });
    assert.deepEqual(takeRequests(dir, () => {}), []);
    assert.equal(resolvePendingDeploy(dir, "r2", false)?.sha, deployed.sha);
    assert.deepEqual([takeRequests(dir, () => {}), resolvePendingDeploy(dir, "r2", true), resolvePendingDeploy(dir, "../x", true)], [[], undefined, undefined]);
    resolvePendingDeploy(dir, "r1", true);
    const [request] = takeRequests(dir, () => {});
    assert.deepEqual(request, { sha: deployed.sha, reason: "self edit", threadId: "T9", id: "r1" });
    // The panel's deploy history: each approval is one row with its thread and how it ended; the queue lists what waits.
    const history = readDeployHistory(dir);
    const byId = new Map(history.map((r) => [r.id, r]));
    assert.deepEqual([byId.get("r1")?.status, byId.get("r1")?.threadId, byId.get("r2")?.status, byId.get(oldApproval.id)?.status, byId.get(otherThread.id)?.status], ["queued", "T9", "discarded", "superseded", "discarded"]);
    stagePendingDeploy(dir, "r3", { sha: deployed.sha, reason: "waits", threadId: "T7" });
    assert.deepEqual(readDeployQueue(dir).filter((q) => q.id === "r3").map((q) => [q.box, q.id, q.threadId]), [["pending", "r3", "T7"]]);
    recordDeploy(dir, "r3", { step: "stamped", check: "stale", ran: "none" });
    resolvePendingDeploy(dir, "r3", false, "closed");
    const r3 = readDeployHistory(dir).find((r) => r.id === "r3");
    assert.deepEqual([r3?.status, r3?.verified], ["closed", { check: "stale", ran: "none" }]);
  }
  passed = true;
} finally {
  await finish(passed);
}
