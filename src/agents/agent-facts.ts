// What the settings, the orchestrator and the threads need of an agent without the definitions and their files (agents.ts):
// nearly every check loads one of those three, and a change to a built-in's description is none of their business.
import { OWNER_CHAT } from "../orchestrator/chat.ts";
import type { AgentSnapshot, AgentTrial } from "./agents.ts";

export const sameSnapshot = (a: AgentSnapshot, b: AgentSnapshot): boolean =>
  a.id === b.id && a.model === b.model && a.prompt === b.prompt && a.account === b.account && JSON.stringify(a.tools ?? null) === JSON.stringify(b.tools ?? null);

/** Events that can bring work a trial agent could take. */
const TRIAL_EVENTS: ReadonlySet<string> = new Set([...OWNER_CHAT, "rss.item", "watch.changed", "schedule.fired", "agenda.due", "thread.split", "drive.tick", "drive.boundary", "drive.prepare", "drive.idle"]);

/** The line after an event that sends work to the agents on trial; "" when none is, or the event brings no work. */
export function trialNote(event: { type: string; payload?: unknown }, trials: readonly { id: string; trial: AgentTrial }[]): string {
  const members = event.type === "batch" ? (event.payload as { events?: { type: string }[] } | undefined)?.events ?? [] : [event];
  if (trials.length === 0 || !members.some((e) => TRIAL_EVENTS.has(e.type))) return "";
  return trials.map(({ id, trial }) => `\n\n[시험 기간: ${id}, ${trial.until}까지] ${trial.task}`).join("");
}

/** The secret holding a named Claude account's token (from `claude setup-token` run while logged into that account). */
export const accountSecret = (account: string): string => `claude-code-oauth-token-${account}`;

export const DEFAULT_AGENT = "opus";

/**
 * Whether a model is frontier-class (Claude Opus, Gemini Neon, OpenAI Astra). Only these may face the user: smaller
 * models (sonnet, haiku, hydrogen, luna, sol) misread the user's intent and are kept to spawned threads and automation.
 */
export function isFrontierModel(model: string): boolean {
  const m = model.toLowerCase();
  return m.includes("opus") || m === "gemini-app" || m.includes("neon") || m.includes("astra");
}
