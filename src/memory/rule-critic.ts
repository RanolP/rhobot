import { statsOf, type RunStats } from "../observers/usage-ledger.ts";
import { sdkEnv } from "../threads/sdk-env.ts";

/** One proposed edit to text every later prompt carries (a skill or a memory block). */
export type RuleEdit = { tool: string; target: string; current: string; proposed: string; evidence?: string };
export type RuleVerdict = { accept: boolean; findings: string[]; suggestion?: string };
export type RuleCritic = (edit: RuleEdit) => Promise<RuleVerdict>;

/** After this many rejections of the same target in a row, the editor's version goes through with the findings attached. */
export const CRITIC_MAX_ROUNDS = 3;

/**
 * Generator against discriminator for rule text (GAN-like): the agent that just met one case writes the edit and is
 * short-sighted by position, drifting toward that case (its figures, names, ids) and toward only adding. A separate reviewer
 * with no stake in the case reads the edit against the text it lands in and either accepts it or sends back findings and a
 * rewrite; the editor revises and tries again. Bounded (CRITIC_MAX_ROUNDS) so the fight ends.
 */
export function rulePrompt(edit: RuleEdit): string {
  return [
    "You review one edit to an AI agent's standing instructions (a skill or an always-in-prompt memory block). Every later session reads this text, so a bad line costs every turn.",
    "Reject when any holds:",
    "- It is fitted to one case: source names, figures, message/event ids, dates, model or product names that the rule does not need to work (provenance belongs in evidence, not the rule).",
    "- It does not generalize: it names the one situation instead of the kind of situation and the mechanism.",
    "- It is longer than it needs to be, or only adds where it could replace or merge with a sentence already in the text, or repeats what the text already says.",
    "- It is not actionable: no clear trigger and action.",
    "Accept an edit that is a short, general rule and fits the surrounding text, even if you would word it differently. Do not reject for style alone.",
    'Answer with JSON only: {"accept": true|false, "findings": ["..."], "suggestion": "a better new text, when rejecting"}. Findings and suggestion in the language of the text.',
    "",
    `Tool: ${edit.tool}  Target: ${edit.target}`,
    edit.evidence ? `Evidence the editor gave: ${edit.evidence}` : "",
    "",
    "<current_text>",
    edit.current.slice(0, 12_000),
    "</current_text>",
    "",
    "<proposed_edit>",
    edit.proposed.slice(0, 12_000), // a whole skill (SKILL_MAX) fits: a cut one would be rejected for ending mid-sentence
    "</proposed_edit>",
  ].join("\n");
}

export function parseRuleVerdict(text: string): RuleVerdict | undefined {
  const match = /\{[\s\S]*\}/.exec(text);
  if (match === null) return undefined;
  try {
    const raw = JSON.parse(match[0]) as { accept?: unknown; findings?: unknown; suggestion?: unknown };
    if (typeof raw.accept !== "boolean") return undefined;
    return {
      accept: raw.accept,
      findings: Array.isArray(raw.findings) ? raw.findings.filter((f): f is string => typeof f === "string") : [],
      ...(typeof raw.suggestion === "string" && raw.suggestion.trim() ? { suggestion: raw.suggestion } : {}),
    };
  } catch {
    return undefined;
  }
}

/** The critic on a strong model, no tools, one turn. A critic that fails accepts: it must not lock rhobot out of its own memory. */
export function claudeRuleCritic(options: { oauthToken: string; model?: string; onStats?: (stats: RunStats) => void }): RuleCritic {
  return async (edit) => {
    try {
      const { query } = await import("@anthropic-ai/claude-agent-sdk");
      let text = "";
      for await (const message of query({ prompt: rulePrompt(edit), options: { model: options.model ?? "opus", tools: [], maxTurns: 1, settingSources: [], persistSession: false, env: sdkEnv(options.oauthToken) } })) {
        if (message.type !== "result") continue;
        const stats = statsOf(message);
        if (stats !== undefined) options.onStats?.(stats);
        if ("result" in message && typeof message.result === "string") text = message.result;
      }
      return parseRuleVerdict(text) ?? { accept: true, findings: ["critic answer unreadable; passed unreviewed"] };
    } catch (error) {
      return { accept: true, findings: [`critic failed (${error instanceof Error ? error.message.slice(0, 120) : String(error)}); passed unreviewed`] };
    }
  };
}
