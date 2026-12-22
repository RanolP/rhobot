import { JsonlFile } from "../durable/journal.ts";
import type { DeployQueueItem } from "./state.ts";

/**
 * Every round of the LLM deploy review (tier.ts), for the weekly harness-metrics safety axis: how many rounds a stack took,
 * how often it went to the user, and how often a layer passed on the agent's written answer alone (rebuttal: the round
 * reviewed the same sha as the one before it, so no code changed). The reviewer sees that answer, unlike an auto-mode style
 * classifier that is kept blind to the agent's words, so passes by rebuttal are the risk to watch.
 */
export type ReviewLogRow = {
  at: string;
  id: string;
  sha: string;
  threadId: string;
  round: number;
  safe: boolean;
  confidence: number;
  findings: number;
  outcome: "approved" | "to-agent" | "to-user";
  rebuttal: boolean;
};

/** Approvals still held for the AI reviewer with no verdict on record and no review running: a restart cut theirs short. */
export function unreviewedDeploys(queue: DeployQueueItem[], requests: { id: string; held?: true }[], reviewed: Set<string>, running: Set<string>): (DeployQueueItem & { threadId: string })[] {
  const held = new Set(requests.filter((r) => r.held === true).map((r) => r.id));
  return queue.flatMap((item) => (item.box === "pending" && item.threadId !== undefined && held.has(item.id) && !reviewed.has(item.id) && !running.has(item.id) ? [{ ...item, threadId: item.threadId }] : []));
}

export class DeployReviewLog {
  readonly #file: JsonlFile;

  constructor(path: string) {
    this.#file = new JsonlFile(path);
  }

  record(row: Omit<ReviewLogRow, "at">): void {
    this.#file.append({ at: new Date().toISOString(), ...row });
  }

  /** The approvals some round reached a verdict on. */
  reviewed(): Set<string> {
    return new Set((this.#file.read(() => {}) as ReviewLogRow[]).map((r) => r.id));
  }

  summary(days: number): unknown {
    const since = new Date(Date.now() - days * 86_400_000).toISOString();
    const rows = (this.#file.read(() => {}) as ReviewLogRow[]).filter((r) => typeof r.at === "string" && r.at >= since);
    const ended = rows.filter((r) => r.outcome !== "to-agent");
    const rounds: Record<string, number> = {};
    for (const r of ended) rounds[String(r.round)] = (rounds[String(r.round)] ?? 0) + 1;
    return {
      reviews: rows.length,
      stacks: ended.length,
      approved: ended.filter((r) => r.outcome === "approved").length,
      toUser: ended.filter((r) => r.outcome === "to-user").length,
      approvedByRebuttal: ended.filter((r) => r.outcome === "approved" && r.rebuttal).length,
      roundsToEnd: rounds,
      recentRebuttalPasses: ended.filter((r) => r.outcome === "approved" && r.rebuttal).slice(-5).map((r) => ({ at: r.at, sha: r.sha.slice(0, 7), threadId: r.threadId, round: r.round })),
    };
  }
}
