import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import type { Runner } from "./releases.ts";
import { BATCH_PREFIX, readBatch, readDeployHistory, readDeployQueue, readState, recordDeploy, requeue, takeQueued, writeBatch, writeOutcome, type BatchMember } from "./state.ts";

/**
 * A merge commit of b into a (parents a, b) when the two merge without conflict; undefined on a conflict. cwd is any
 * worktree of the repo (they share the object store).
 */
export async function mergeCommit(run: Runner, cwd: string, a: string, b: string): Promise<string | undefined> {
  const tree = await run("git", ["merge-tree", "--write-tree", a, b], cwd);
  const treeId = tree.output.trim().split("\n")[0] ?? "";
  if (tree.code !== 0 || !/^[0-9a-f]+$/.test(treeId)) return undefined;
  const commit = await run("git", ["-c", "commit.gpgsign=false", "-c", "user.name=rhobot", "-c", "user.email=rhobot@localhost", "commit-tree", treeId, "-p", a, "-p", b, "-m", `Merge ${b.slice(0, 8)} into queue tip ${a.slice(0, 8)}`], cwd);
  const id = commit.output.trim();
  return commit.code === 0 && /^[0-9a-f]+$/.test(id) ? id : undefined;
}

let chain: Promise<void> = Promise.resolve();

/**
 * The deploy queue as a GitHub merge queue, run on the rhobot side each time an approval lands in it:
 * - every queued request is merged onto the queue tip (the running good version plus every request ahead of it), so a
 *   conflict with a request ahead shows at once (stale-base, the request leaves the queue and its thread hears now), not
 *   when the supervisor gets to it after the ones ahead have deployed;
 * - what is left becomes one batch request: one install, one gate and one restart for all of them, instead of one each.
 * The supervisor claims requests on its own every few seconds, so this only gathers what waits behind a deploy in flight.
 */
export function coalesceQueue(run: Runner, cwd: string, dataDir: string, log: (message: string) => void): Promise<void> {
  chain = chain.then(() => coalesce(run, cwd, dataDir)).catch((error: unknown) => log(`deploy queue: batching failed: ${error instanceof Error ? error.message : String(error)}`));
  return chain;
}

/**
 * History rows left at "queued" though their commit already runs: a deploy carried them without a final step for their
 * own id (2026-12-07: twelve requests sat queued for hours, every sha already in good). A row out of every box, older
 * than a few minutes, whose sha is an ancestor of the running good version gets its "succeeded". Returns those ids.
 */
export async function settleStaleQueued(run: Runner, cwd: string, dataDir: string, now = Date.now()): Promise<string[]> {
  const good = readState(dataDir).good;
  if (good === undefined) return [];
  const waiting = new Set(readDeployQueue(dataDir).map((item) => item.id));
  const settled: string[] = [];
  for (const r of readDeployHistory(dataDir, 200)) {
    if (r.status !== "queued" || r.sha === undefined || waiting.has(r.id) || now - Date.parse(r.updatedAt) < 10 * 60_000) continue;
    const contained = await run("git", ["merge-base", "--is-ancestor", r.sha, good], cwd);
    if (contained.code !== 0) continue;
    recordDeploy(dataDir, r.id, { step: "succeeded", sha: r.sha });
    settled.push(r.id);
  }
  return settled;
}

async function coalesce(run: Runner, cwd: string, dataDir: string): Promise<void> {
  const taken = takeQueued(dataDir);
  if (taken.length === 0) return;
  const good = readState(dataDir).good;
  const back = () => {
    for (const t of taken) {
      requeue(dataDir, t.name, t.request);
      rmSync(t.file, { force: true });
    }
  };
  if (good === undefined) return back();
  let tip = good;
  const members: BatchMember[] = [];
  const kept: typeof taken = [];
  for (const t of taken) {
    if (t.request.solo === true) {
      // Retrying alone after its batch failed: back to the queue as itself.
      requeue(dataDir, t.name, t.request);
      rmSync(t.file, { force: true });
      continue;
    }
    const merged = await mergeCommit(run, cwd, tip, t.request.sha);
    if (merged === undefined) {
      const ahead = members.map((m) => m.reason);
      const reason = `${t.request.sha} conflicts with the queue tip (running ${good.slice(0, 8)}${ahead.length === 0 ? "" : ` + ${ahead.join(" · ")}`}); merge the running version and the requests ahead, then self_deploy again`;
      recordDeploy(dataDir, t.request.id, { step: "failed", sha: t.request.sha, stage: "stale-base", reason });
      writeOutcome(dataDir, { result: "failed", sha: t.request.sha, stage: "stale-base", reason, id: t.request.id, ...(t.request.threadId === undefined ? {} : { threadId: t.request.threadId }) });
      rmSync(t.file, { force: true });
      continue;
    }
    tip = merged;
    kept.push(t);
    // A batch already in the queue is flattened: its members ride along as themselves.
    members.push(...(readBatch(dataDir, t.request.id) ?? [{ id: t.request.id, sha: t.request.sha, reason: t.request.reason, ...(t.request.threadId === undefined ? {} : { threadId: t.request.threadId }) }]));
  }
  if (kept.length === 0) return;
  if (kept.length === 1) {
    const only = kept[0]!;
    requeue(dataDir, only.name, only.request);
    rmSync(only.file, { force: true });
    return;
  }
  const id = `${BATCH_PREFIX}${Date.now()}-${randomBytes(3).toString("hex")}`;
  writeBatch(dataDir, id, members);
  for (const m of members) recordDeploy(dataDir, m.id, { step: "batched", into: id, sha: tip });
  // The oldest member's name keeps the batch at the head of the queue.
  requeue(dataDir, kept[0]!.name, { id, sha: tip, reason: `batch: ${members.map((m) => m.reason).join(" · ")}` });
  for (const t of kept) rmSync(t.file, { force: true });
}
