import { query } from "@anthropic-ai/claude-agent-sdk";
import { statsOf, type RunStats } from "../observers/usage-ledger.ts";
import { sdkEnv } from "../threads/agent-thread.ts";
import type { Runner } from "./releases.ts";
import { parseReview, reviewPrompt, type ReviewRound, type ReviewVerdict } from "./tier.ts";

/**
 * The middle review tier's reviewer (tier.ts): a strong model, no tools, one turn, reads the commit messages and the diff of
 * the whole stack from the running version and answers a verdict. Any failure is an unsafe verdict, so the user decides.
 */
export function claudeDeployReviewer(options: { oauthToken: string; model?: string; onStats?: (stats: RunStats) => void }) {
  return async (run: Runner, worktree: string, base: string | undefined, sha: string, rounds: ReviewRound[] = []): Promise<ReviewVerdict> => {
    try {
      const from = base ?? `${sha}^`;
      const log = await run("git", ["log", "--format=%s", `${from}..${sha}`], worktree);
      const diff = await run("git", ["diff", "--no-renames", "-U5", from, sha], worktree);
      if (log.code !== 0 || diff.code !== 0) return { safe: false, confidence: 0, summary: "diff를 읽지 못함", findings: ["git 실패"] };
      let text = "";
      for await (const message of query({
        prompt: reviewPrompt(log.output.trim(), diff.output, undefined, rounds),
        options: { model: options.model ?? "opus", tools: [], maxTurns: 1, settingSources: [], persistSession: false, env: sdkEnv(options.oauthToken) },
      })) {
        if (message.type !== "result") continue;
        const stats = statsOf(message);
        if (stats !== undefined) options.onStats?.(stats);
        if ("result" in message && typeof message.result === "string") text = message.result;
      }
      return parseReview(text);
    } catch (error) {
      return { safe: false, confidence: 0, summary: "리뷰어 실패", findings: [error instanceof Error ? error.message.slice(0, 300) : String(error)] };
    }
  };
}
