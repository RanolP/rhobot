import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { statsOf, type RunStats } from "../observers/usage-ledger.ts";
import { sdkEnv } from "../threads/sdk-env.ts";
import { WHOLE_DIFF, type Runner } from "./releases.ts";
import { insideDir } from "./file-permission.ts";
import { parseReview, reviewPrompt, type ReviewRound, type ReviewVerdict } from "./tier.ts";

/** Read-only tools the reviewer gets on a snapshot of the reviewed commit. */
const REVIEW_TOOLS = ["Read", "Grep", "Glob"];
/** Enough turns to follow callers and the files a change touches, bounded so a review cannot run away. */
const REVIEW_MAX_TURNS = 40;

/** The reviewer may read only inside the snapshot: a read tool on a path in it is allowed, anything else is denied. */
export function reviewToolPermission(snapshot: string, name: string, input: Record<string, unknown>): { behavior: "allow"; updatedInput: Record<string, unknown> } | { behavior: "deny"; message: string } {
  const path = input["file_path"] ?? input["path"] ?? snapshot;
  return REVIEW_TOOLS.includes(name) && typeof path === "string" && insideDir(snapshot, path)
    ? { behavior: "allow", updatedInput: input }
    : { behavior: "deny", message: `only ${REVIEW_TOOLS.join(", ")} inside ${snapshot}` };
}

/**
 * The middle review tier's reviewer (tier.ts): a strong model reads the commit messages and the diff of the whole stack from
 * the running version, and may read the repository at the reviewed commit (a detached git worktree, read tools only) to check
 * callers and context instead of guessing (repo access makes a reviewer catch more and false-alarm less: OpenAI, "A Practical
 * Approach to Verifying Code at Scale"). Any failure is an unsafe verdict, so the user decides.
 */
export function claudeDeployReviewer(options: { oauthToken: string; model?: string; onStats?: (stats: RunStats) => void }) {
  return async (run: Runner, worktree: string, base: string | undefined, sha: string, rounds: ReviewRound[] = []): Promise<ReviewVerdict> => {
    let snapshot: string | undefined;
    try {
      const from = base ?? `${sha}^`;
      const log = await run("git", ["log", "--format=%s", `${from}..${sha}`], worktree);
      const diff = await run("git", ["diff", "--no-renames", "-U5", from, sha], worktree, WHOLE_DIFF);
      if (log.code !== 0 || diff.code !== 0) return { safe: false, confidence: 0, summary: "diff를 읽지 못함", findings: ["git 실패"] };
      // A snapshot, not the live worktree: the agent may keep editing it (stacking) while the review runs.
      const dir = await mkdtemp(join(tmpdir(), "rhobot-review-"));
      const added = await run("git", ["worktree", "add", "--detach", dir, sha], worktree);
      if (added.code === 0) snapshot = dir;
      else await rm(dir, { recursive: true, force: true });
      const { query } = await import("@anthropic-ai/claude-agent-sdk");
      let text = "";
      for await (const message of query({
        prompt: reviewPrompt(log.output.trim(), diff.output, undefined, rounds, snapshot),
        options: {
          model: options.model ?? "opus",
          ...(snapshot === undefined
            ? { tools: [], maxTurns: 1 }
            : { tools: REVIEW_TOOLS, maxTurns: REVIEW_MAX_TURNS, cwd: snapshot, canUseTool: async (name: string, input: Record<string, unknown>) => reviewToolPermission(snapshot as string, name, input) }),
          settingSources: [],
          persistSession: false,
          env: sdkEnv(options.oauthToken),
        },
      })) {
        if (message.type !== "result") continue;
        const stats = statsOf(message);
        if (stats !== undefined) options.onStats?.(stats);
        if ("result" in message && typeof message.result === "string") text = message.result;
      }
      return parseReview(text);
    } catch (error) {
      return { safe: false, confidence: 0, summary: "리뷰어 실패", findings: [error instanceof Error ? error.message.slice(0, 300) : String(error)] };
    } finally {
      if (snapshot !== undefined) {
        await run("git", ["worktree", "remove", "--force", snapshot], worktree).catch(() => undefined);
        await rm(snapshot, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  };
}
