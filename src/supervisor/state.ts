import { appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

/** Which sha runs, which one last passed a deploy, and the one before it (the crash-loop fallback). */
export type DeployState = {
  current?: string;
  good?: string;
  previousGood?: string;
  lastDeploy?: { sha: string; at: string; result: "ok" | "failed"; stage?: string; reason?: string; threadId?: string };
};
/** id ties a deploy's history together: the approval request id for an agent's deploy, a generated one for a manual deploy. */
/**
 * base: stacked deploys work like stacked PRs. A thread's pending approvals form one stack, each its own layer with its own
 * approval; base is the sha of the layer right below when this one was requested (absent at the bottom). Approving a layer
 * deploys it with every layer below (their approvals close as included); the layers above keep waiting. Discarding a layer
 * drops only its commits and replays the layers above onto its base (restack), so they stay requestable.
 */
/** solo: never batched again; set when a batch it rode in failed and its members retry one by one. */
export type DeployRequest = { sha: string; reason: string; threadId?: string; rollback?: true; id?: string; base?: string; stat?: string; solo?: true };

/** Every thread's waiting stack (bottom layer first), for the stack log on /status. */
export function pendingStacks(dataDir: string): DeployQueueItem[][] {
  const threads = new Set(readDeployQueue(dataDir).flatMap((item) => (item.box === "pending" && item.threadId !== undefined ? [item.threadId] : [])));
  return [...threads].map((threadId) => pendingLayers(dataDir, threadId));
}

/** A thread's stack: its pending self-deploy approvals, bottom layer first. */
export function pendingLayers(dataDir: string, threadId: string): DeployQueueItem[] {
  const pending = readDeployQueue(dataDir)
    .filter((item) => item.box === "pending" && item.threadId === threadId)
    .sort((a, b) => (a.since < b.since ? -1 : a.since > b.since ? 1 : 0));
  // Follow the base links upward (a restack rewrites files, so mtime alone can tie); leftovers keep their time order.
  const shas = new Set(pending.map((item) => item.sha));
  const ordered: DeployQueueItem[] = [];
  let next = pending.find((item) => item.base === undefined || !shas.has(item.base));
  while (next !== undefined && !ordered.includes(next)) {
    ordered.push(next);
    const below: DeployQueueItem = next;
    next = pending.find((item) => item.base === below.sha && !ordered.includes(item));
  }
  return [...ordered, ...pending.filter((item) => !ordered.includes(item))];
}

/** Rewrites a pending layer's sha and base after a restack; the approval (request id) stays the same. */
export function restagePendingDeploy(dataDir: string, requestId: string, update: { sha: string; base?: string }): void {
  if (!/^[A-Za-z0-9_-]+$/.test(requestId)) return;
  const file = dir(dataDir, "pending", `${requestId}.json`);
  let request: DeployRequest;
  try {
    request = JSON.parse(readFileSync(file, "utf8")) as DeployRequest;
  } catch {
    return;
  }
  const { base: _old, ...rest } = request;
  writeAtomic(file, { ...rest, sha: update.sha, ...(update.base === undefined ? {} : { base: update.base }) });
}
/** timings: wall time in ms of each deploy stage that ran (tree, prepare, typecheck, check, probe, handover). */
export type DeployOutcome = { result: "ok" | "failed"; sha: string; stage?: string; reason?: string; logTail?: string; threadId?: string; id?: string; timings?: Record<string, number> };

/**
 * One step of a deploy's life, appended to supervisor/history.jsonl by whichever process takes it (rhobot or the
 * supervisor). The panel folds the steps of one id into one row.
 */
export type DeployStep =
  | { step: "requested"; sha: string; reason: string; threadId?: string } // staged, waiting for the user's approval
  | { step: "discarded" | "superseded" | "closed" } // never queued: the user said discard, a newer approval replaced it, or it was closed
  | { step: "queued"; sha: string; reason: string; threadId?: string } // approved (or manual), waiting for the supervisor
  | { step: "started" }
  | { step: "merged"; sha: string } // deployed as a clean merge with the running good version
  | { step: "batched"; into: string; sha: string } // carried by batch request `into` (one gate and one restart for the batch)
  | { step: "succeeded"; sha: string }
  | { step: "failed"; sha: string; stage?: string; reason?: string; threadId?: string }
  | { step: "delivered"; to: string; eventId?: string } // the deploy.* event went to `to` (thread:<id>, or router for a closed or no thread)
  | { step: "tiered"; tier: string; areas: string[]; adaptive?: true } // the review tier and the areas (tier.ts areaOf) the stack touched
  | { step: "stamped"; check: string; ran: string }; // how it was verified when asked for: self-check.ts checkStamp, and what the agent says it ran ("none")
export type DeployHistoryEntry = DeployStep & { id: string; at: string };

const dir = (dataDir: string, ...parts: string[]) => join(dataDir, "supervisor", ...parts);

/** Appends one step; a failure to write history never stops a deploy. */
export function recordDeploy(dataDir: string, id: string, step: DeployStep): void {
  try {
    mkdirSync(dir(dataDir), { recursive: true });
    appendFileSync(dir(dataDir, "history.jsonl"), `${JSON.stringify({ id, at: new Date().toISOString(), ...step })}\n`);
  } catch (error) {
    console.error(`deploy history not written: ${(error as Error).message}`);
  }
}

/** One deploy, its steps folded: where it stands now and how it got there. */
export type DeployRecord = {
  id: string;
  sha?: string;
  deployedSha?: string;
  reason?: string;
  threadId?: string;
  status: "awaiting-approval" | "queued" | "deploying" | "succeeded" | "failed" | "discarded" | "superseded" | "closed";
  requestedAt: string;
  updatedAt: string;
  stage?: string;
  failure?: string;
  deliveredTo?: string;
  eventId?: string;
  tier?: string;
  areas?: string[];
  verified?: { check: string; ran: string };
};

/** The last `limit` deploys, newest first, folded from history.jsonl; unreadable lines are skipped. */
export function readDeployHistory(dataDir: string, limit = 30): DeployRecord[] {
  let text: string;
  try {
    text = readFileSync(dir(dataDir, "history.jsonl"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const records = new Map<string, DeployRecord>();
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let e: DeployHistoryEntry;
    try {
      e = JSON.parse(line) as DeployHistoryEntry;
    } catch {
      continue;
    }
    if (typeof e.id !== "string") continue;
    const r: DeployRecord = records.get(e.id) ?? { id: e.id, status: "queued", requestedAt: e.at, updatedAt: e.at };
    r.updatedAt = e.at;
    switch (e.step) {
      case "requested":
      case "queued":
        r.sha ??= e.sha;
        r.reason ??= e.reason;
        if (e.threadId !== undefined) r.threadId ??= e.threadId;
        r.status = e.step === "requested" ? "awaiting-approval" : "queued";
        break;
      case "discarded":
      case "superseded":
      case "closed":
        r.status = e.step;
        break;
      case "started":
        r.status = "deploying";
        break;
      case "merged":
      case "batched":
        r.deployedSha = e.sha;
        break;
      case "succeeded":
        r.status = "succeeded";
        r.sha ??= e.sha;
        break;
      case "failed":
        r.status = "failed";
        r.sha ??= e.sha;
        if (e.threadId !== undefined) r.threadId ??= e.threadId;
        if (e.stage !== undefined) r.stage = e.stage;
        if (e.reason !== undefined) r.failure = e.reason;
        break;
      case "delivered":
        r.deliveredTo = e.to;
        if (e.eventId !== undefined) r.eventId = e.eventId;
        break;
      case "tiered":
        r.tier = e.tier;
        if (Array.isArray(e.areas)) r.areas = e.areas;
        break;
      case "stamped":
        r.verified = { check: e.check, ran: e.ran };
        break;
    }
    records.set(e.id, r);
  }
  return [...records.values()].sort((a, b) => (a.requestedAt < b.requestedAt ? 1 : a.requestedAt > b.requestedAt ? -1 : 0)).slice(0, limit);
}

/** What waits right now, read from the boxes without taking anything: approvals, the supervisor's queue, and the deploy in flight. */
export type DeployQueueItem = DeployRequest & { id: string; box: "pending" | "requests" | "inflight"; since: string };
export function readDeployQueue(dataDir: string): DeployQueueItem[] {
  const boxes = ["inflight", "requests", "pending"] as const;
  return boxes.flatMap((box) => {
    let names: string[];
    try {
      names = readdirSync(dir(dataDir, box)).filter((n) => n.endsWith(".json")).sort();
    } catch {
      return [];
    }
    return names.flatMap((name) => {
      const file = dir(dataDir, box, name);
      try {
        const request = JSON.parse(readFileSync(file, "utf8")) as DeployRequest;
        return [{ ...request, id: request.id ?? name.replace(/\.json$/, ""), box, since: statSync(file).mtime.toISOString() }];
      } catch {
        return [];
      }
    });
  });
}

function writeAtomic(file: string, value: unknown): void {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2));
  renameSync(`${file}.tmp`, file);
}

export function readState(dataDir: string): DeployState {
  try {
    return JSON.parse(readFileSync(dir(dataDir, "state.json"), "utf8")) as DeployState;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

export const writeState = (dataDir: string, state: DeployState): void => writeAtomic(dir(dataDir, "state.json"), state);

/** Files sort by name = creation order; the random suffix keeps two writes in one millisecond apart. */
const queue = (dataDir: string, box: string, value: unknown): string => {
  const file = dir(dataDir, box, `${Date.now()}-${randomBytes(3).toString("hex")}.json`);
  writeAtomic(file, value);
  return file;
};

/** Reads and deletes every file in the box, oldest first; an unreadable file is reported and deleted. */
function take<T>(dataDir: string, box: string, log: (message: string) => void): T[] {
  const path = dir(dataDir, box);
  let names: string[];
  try {
    names = readdirSync(path).filter((n) => n.endsWith(".json")).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return names.flatMap((name) => {
    const file = join(path, name);
    try {
      return [JSON.parse(readFileSync(file, "utf8")) as T];
    } catch (error) {
      log(`supervisor: ${file} unreadable, dropped: ${(error as Error).message}`);
      return [];
    } finally {
      rmSync(file, { force: true });
    }
  });
}

/** Asks the supervisor to deploy sha; it picks the request up within a few seconds. */
export function writeDeployRequest(dataDir: string, request: DeployRequest): string {
  const id = request.id ?? `manual-${Date.now()}-${randomBytes(3).toString("hex")}`;
  const file = queue(dataDir, "requests", { ...request, id });
  recordDeploy(dataDir, id, { step: "queued", sha: request.sha, reason: request.reason, ...(request.threadId === undefined ? {} : { threadId: request.threadId }) });
  return file;
}
export const takeRequests = (dataDir: string, log: (message: string) => void): DeployRequest[] => take(dataDir, "requests", log);

/**
 * Moves the oldest request into inflight/ and returns it; the file stays there until finishRequest, so a supervisor that
 * stops or dies mid-deploy finds it again at start (takeInflight) and can tell the waiting thread.
 */
export function claimRequest(dataDir: string, log: (message: string) => void): { request: DeployRequest; file: string } | undefined {
  const path = dir(dataDir, "requests");
  let names: string[];
  try {
    names = readdirSync(path).filter((n) => n.endsWith(".json")).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  for (const name of names) {
    const file = dir(dataDir, "inflight", name);
    mkdirSync(dir(dataDir, "inflight"), { recursive: true });
    renameSync(join(path, name), file);
    try {
      return { request: JSON.parse(readFileSync(file, "utf8")) as DeployRequest, file };
    } catch (error) {
      log(`supervisor: ${file} unreadable, dropped: ${(error as Error).message}`);
      rmSync(file, { force: true });
    }
  }
  return undefined;
}
export const finishRequest = (file: string): void => rmSync(file, { force: true });

/** A batch request's members: the queued requests it carries, oldest first (batch.ts). */
export type BatchMember = { id: string; sha: string; reason: string; threadId?: string };
export const BATCH_PREFIX = "batch-";
export function readBatch(dataDir: string, id: string): BatchMember[] | undefined {
  if (!id.startsWith(BATCH_PREFIX) || !/^[A-Za-z0-9_-]+$/.test(id)) return undefined;
  try {
    return JSON.parse(readFileSync(dir(dataDir, "batches", `${id}.json`), "utf8")) as BatchMember[];
  } catch {
    return undefined;
  }
}
export const writeBatch = (dataDir: string, id: string, members: BatchMember[]): void => writeAtomic(dir(dataDir, "batches", `${id}.json`), members);

/**
 * Takes every queued request out of requests/ the way the supervisor claims one (a rename, so a file it took first is
 * simply missed), oldest first; nothing is taken while a rollback waits, since a rollback must not be merged forward.
 */
export function takeQueued(dataDir: string): { request: DeployRequest & { id: string }; name: string; file: string }[] {
  const path = dir(dataDir, "requests");
  // Left over from a batching cut short by a restart: back to the queue first.
  try {
    for (const name of readdirSync(dir(dataDir, "batching")).filter((n) => n.endsWith(".json"))) renameSync(dir(dataDir, "batching", name), join(path, name));
  } catch {
    // no batching dir
  }
  let names: string[];
  try {
    names = readdirSync(path).filter((n) => n.endsWith(".json")).sort();
  } catch {
    return [];
  }
  const peek = names.flatMap((name) => {
    try {
      return [JSON.parse(readFileSync(join(path, name), "utf8")) as DeployRequest];
    } catch {
      return [];
    }
  });
  if (peek.some((r) => r.rollback === true)) return [];
  mkdirSync(dir(dataDir, "batching"), { recursive: true });
  return names.flatMap((name) => {
    const to = dir(dataDir, "batching", name);
    try {
      renameSync(join(path, name), to);
    } catch {
      return []; // the supervisor took it
    }
    try {
      const request = JSON.parse(readFileSync(to, "utf8")) as DeployRequest;
      return [{ request: { ...request, id: request.id ?? name.replace(/\.json$/, "") }, name, file: to }];
    } catch {
      rmSync(to, { force: true });
      return [];
    }
  });
}
/** Puts a request (back) in the supervisor's queue under name, without a new history step. */
export const requeue = (dataDir: string, name: string, request: DeployRequest): void => writeAtomic(dir(dataDir, "requests", name), request);

/**
 * An agent's deploy waits in pending/ for the user's decision: the gate runs the candidate's own code (check script,
 * install scripts) as the user, so no agent commit reaches it without a human yes.
 */
export function stagePendingDeploy(dataDir: string, requestId: string, request: DeployRequest): void {
  writeAtomic(dir(dataDir, "pending", `${requestId}.json`), { ...request, id: requestId });
  recordDeploy(dataDir, requestId, { step: "requested", sha: request.sha, reason: request.reason, ...(request.threadId === undefined ? {} : { threadId: request.threadId }) });
}

/**
 * Answers a pending deploy: approved moves it to the supervisor's queue; otherwise it is dropped, recorded in the history as
 * `why` (the user's discard by default). Undefined when requestId is no pending deploy.
 */
export function resolvePendingDeploy(dataDir: string, requestId: string, approved: boolean, why: "discarded" | "superseded" | "closed" = "discarded"): DeployRequest | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(requestId)) return undefined;
  const file = dir(dataDir, "pending", `${requestId}.json`);
  let request: DeployRequest;
  try {
    request = JSON.parse(readFileSync(file, "utf8")) as DeployRequest;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (approved) writeDeployRequest(dataDir, { ...request, id: requestId });
  else recordDeploy(dataDir, requestId, { step: why });
  rmSync(file, { force: true });
  return request;
}
/** A newer approval in a thread supersedes its older self-deploy approvals: close them and drop their staged deploys. Other requests stay. */
export function closeSupersededDeploys(
  dataDir: string,
  requests: { all(): { id: string; threadId: string }[]; close(id: string): boolean },
  threadId: string,
  keepId: string,
): void {
  for (const request of requests.all()) {
    if (request.threadId !== threadId || request.id === keepId) continue;
    if (resolvePendingDeploy(dataDir, request.id, false, "superseded") !== undefined) requests.close(request.id);
  }
}
export const takeInflight = (dataDir: string, log: (message: string) => void): DeployRequest[] => take(dataDir, "inflight", log);
export const writeOutcome = (dataDir: string, outcome: DeployOutcome): string => queue(dataDir, "outcomes", outcome);

/**
 * The running rhobot turns each outcome the supervisor left into a deploy.* event; threadId only while that thread is open.
 * True when a batch's members went back to the queue to be batched again (coalesceQueue).
 */
export function deliverOutcomes(dataDir: string, submit: (input: { type: string; payload: DeployOutcome; threadId?: string }) => { id: string } | void, isOpen: (threadId: string) => boolean, log: (message: string) => void): boolean {
  let rebatch = false;
  // A batch's outcome goes to every request it carried, each to its own thread (see batch.ts).
  const outcomes = take<DeployOutcome>(dataDir, "outcomes", log).flatMap((outcome) => {
    const members = outcome.id === undefined ? undefined : readBatch(dataDir, outcome.id);
    if (members === undefined) return [outcome];
    // Like a merge queue ejecting only the culprit: a failed batch tells no member it failed, since any one of them may be
    // the cause. Each goes back to the queue alone (solo, never batched again), so only the one that fails by itself hears.
    // A stale-base batch never ran: the deploy ahead of it went good and conflicts with some member. Merging the members onto
    // the new good version finds that one without a gate, so they go back batchable and the caller batches them again.
    if (outcome.result !== "ok" && members.length > 1) {
      const stale = outcome.stage === "stale-base";
      members.forEach((member, i) => {
        requeue(dataDir, `${Date.now()}-${String(i).padStart(2, "0")}-${member.id}.json`, { sha: member.sha, reason: member.reason, id: member.id, ...(stale ? {} : { solo: true as const }), ...(member.threadId === undefined ? {} : { threadId: member.threadId }) });
        recordDeploy(dataDir, member.id, { step: "queued", sha: member.sha, reason: member.reason, ...(member.threadId === undefined ? {} : { threadId: member.threadId }) });
      });
      rebatch ||= stale;
      log(stale ? `deploy queue: the running version moved under batch ${outcome.id}; its ${members.length} requests are batched again` : `deploy queue: batch ${outcome.id} failed at ${outcome.stage ?? "?"}; its ${members.length} requests retry one by one`);
      return [];
    }
    return members.map((member) => {
      const reason = outcome.result === "ok" ? undefined : `batch of ${members.length} (${members.map((m) => m.reason).join(" · ")}): ${outcome.reason ?? ""}`;
      recordDeploy(dataDir, member.id, outcome.result === "ok" ? { step: "succeeded", sha: outcome.sha } : { step: "failed", sha: outcome.sha, ...(outcome.stage === undefined ? {} : { stage: outcome.stage }), ...(reason === undefined ? {} : { reason: reason.slice(0, 2000) }) });
      const { threadId: _t, id: _i, ...rest } = outcome;
      return { ...rest, ...(reason === undefined ? {} : { reason }), id: member.id, ...(member.threadId === undefined ? {} : { threadId: member.threadId }) };
    });
  });
  for (const outcome of outcomes) {
    const open = outcome.threadId !== undefined && isOpen(outcome.threadId) ? outcome.threadId : undefined;
    const event = submit({ type: outcome.result === "ok" ? "deploy.succeeded" : "deploy.failed", payload: outcome, ...(open !== undefined ? { threadId: open } : {}) });
    if (outcome.id === undefined) continue;
    const to = open !== undefined ? `thread:${open}` : outcome.threadId !== undefined ? `router (thread ${outcome.threadId} closed)` : "router";
    recordDeploy(dataDir, outcome.id, { step: "delivered", to, ...(event ? { eventId: event.id } : {}) });
  }
  return rebatch;
}

/** What a standing-problem notice should do now: raise a new or changed problem, clear a gone one, or stay quiet. */
export type NoticeChange = "raise" | "clear" | "quiet";

/**
 * Remembers the problem kinds last told for a topic (supervisor/notices.json; not state.json, which the supervisor rewrites
 * from memory) and says whether the user hears of them: a problem that persists across deploys and core starts is told once,
 * not as one new web chat thread per deploy (2026-12-09 review), and its clearing is told once too.
 */
export function recordNotice(dataDir: string, topic: string, kinds: readonly string[]): NoticeChange {
  const file = dir(dataDir, "notices.json");
  let notices: Record<string, string[]> = {};
  try {
    notices = JSON.parse(readFileSync(file, "utf8")) as Record<string, string[]>;
  } catch {}
  const before = notices[topic] ?? [];
  const now = [...new Set(kinds)].sort();
  if (now.join("\n") === before.join("\n")) return "quiet";
  if (now.length === 0) delete notices[topic];
  else notices[topic] = now;
  writeAtomic(file, notices);
  return now.length === 0 ? "clear" : "raise";
}
