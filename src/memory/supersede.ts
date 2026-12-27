import { statsOf, type RunStats } from "../observers/usage-ledger.ts";
import { sdkEnv } from "../threads/sdk-env.ts";
import type { OkfMemory } from "./okf.ts";

export type SupersedeNote = { path: string; text: string };
export type Superseded = { path: string; why: string };
/** Which of the older notes the new note makes wrong or obsolete. */
export type SupersedeJudge = (note: SupersedeNote, older: SupersedeNote[]) => Promise<Superseded[]>;

/** How many nearest older notes one write is checked against. */
const CANDIDATES = 6;
/** The judge sees an older note whole or not at all: from a cut one it cannot tell what deleting would lose. */
const OLDER_MAX = 8_000;
/**
 * Folders kept to be asked about later (sources, topic wikis, records, drafts that agenda items point at): a newer note
 * never makes these obsolete, and a write there sets no way of working that could replace an old one. So are the dated
 * series (a newer measurement does not make last week's wrong), the notes the code itself reads (private/terms.md is the
 * leak gate's word list, work/scrum/ the board's settings, ops/ switches) and every folder's own page (index.md).
 */
const KEPT = /^(archive|news|ops|personal|private|projects|research|stickers|wiki|todo|blocks|skills|work\/scrum|rhobot\/(experiments|harness-metrics|insights|prepared|prompt-cache|reviews|whats-new))\/|(^|\/)index\.md$/;

/**
 * Agents only add. Asked to change how something is done, the writer adds the new way (or a "do not" note) and the old note
 * that describes the old way stays, keeps being found and keeps being followed; a delete tool does not fix that, because
 * the writer does not think of calling it. So the writer stays append-only and the memory does the deleting: after each
 * note write, the nearest older notes go to a separate judge, and those the new note contradicts or replaces are removed
 * (kept in history, so it is reversible). Only whole notes of type note go: KEPT folders, blocks and skills stay.
 */
export function supersedePrompt(note: SupersedeNote, older: SupersedeNote[]): string {
  return [
    "An AI agent's long-term memory is a folder of markdown notes. A new note was just written. Decide which of the older notes below it makes wrong or obsolete, so they can be deleted.",
    "Delete an older note only when keeping it would mislead a later reader: it states a fact the new note contradicts (newer information wins), or it describes a way of doing something the new note replaces, or the new note fully covers it.",
    "Deleting removes the whole note: when only part of it is outdated and the rest still holds and is not in the new note, keep it.",
    "Keep notes that are merely related, add detail the new note lacks, are about another subject, or record history on purpose (logs, ledgers, streams of dated entries). When unsure, keep.",
    'Answer with JSON only: {"delete": [{"path": "...", "why": "one line"}]} (an empty list when nothing should go).',
    "",
    `<new_note path="${note.path}">`,
    note.text.slice(0, 8_000),
    "</new_note>",
    "",
    ...older.flatMap((o) => [`<older_note path="${o.path}">`, o.text, "</older_note>", ""]),
  ].join("\n");
}

export function parseSuperseded(text: string, allowed: ReadonlySet<string>): Superseded[] {
  const match = /\{[\s\S]*\}/.exec(text);
  if (match === null) return [];
  try {
    const raw = JSON.parse(match[0]) as { delete?: unknown };
    if (!Array.isArray(raw.delete)) return [];
    return raw.delete.flatMap((d) => {
      const { path, why } = (d ?? {}) as { path?: unknown; why?: unknown };
      return typeof path === "string" && allowed.has(path) ? [{ path, why: typeof why === "string" ? why : "" }] : [];
    });
  } catch {
    return [];
  }
}

/** The judge on a fast model, no tools, one turn. A judge that fails deletes nothing and says so in the log. */
export function claudeSupersedeJudge(options: { oauthToken: string; model?: string; onStats?: (stats: RunStats) => void }): SupersedeJudge {
  return async (note, older) => {
    if (older.length === 0) return [];
    try {
      const { query } = await import("@anthropic-ai/claude-agent-sdk");
      let text = "";
      for await (const message of query({ prompt: supersedePrompt(note, older), options: { model: options.model ?? "sonnet", tools: [], maxTurns: 1, settingSources: [], persistSession: false, env: sdkEnv(options.oauthToken) } })) {
        if (message.type !== "result") continue;
        const stats = statsOf(message);
        if (stats !== undefined) options.onStats?.(stats);
        if ("result" in message && typeof message.result === "string") text = message.result;
      }
      return parseSuperseded(text, new Set(older.map((o) => o.path)));
    } catch (error) {
      console.error(`memory: supersede judge failed for ${note.path}: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  };
}

/** The search words of a note: its path segments, title, description and tags. */
function noteWords(path: string, text: string): string {
  const head = text.startsWith("---") ? text.slice(0, Math.max(0, text.indexOf("\n---", 3))) : "";
  const pick = (key: string) => new RegExp(`^${key}: (.*)$`, "m").exec(head)?.[1] ?? "";
  const words = [path.replace(/\.md$/, "").split(/[/_-]/), pick("title"), pick("description"), pick("tags")].flat().join(" ");
  return words.replace(/["[\],.:()]/g, " ").split(/\s+/).filter((w) => w.length >= 2).slice(0, 24).join(" ");
}

/** Checks one just-written note against its nearest older notes and deletes the superseded ones. Returns what it deleted. */
export async function supersede(memory: OkfMemory, path: string, judge: SupersedeJudge): Promise<Superseded[]> {
  if (KEPT.test(path)) return [];
  const text = memory.read(path);
  const words = noteWords(path, text);
  if (words === "") return [];
  // Most hits are in KEPT folders, so the nearest deletable ones are picked from a longer list.
  const older = memory.search(words, 100)
    .filter((h) => h.path !== path && h.type === "note" && !KEPT.test(h.path))
    .map((h) => ({ path: h.path, text: memory.read(h.path) }))
    .filter((o) => o.text.length <= OLDER_MAX)
    .slice(0, CANDIDATES);
  if (older.length === 0) return [];
  const gone: Superseded[] = [];
  for (const s of await judge({ path, text }, older)) {
    try {
      memory.remove(s.path, `superseded by ${path}: ${s.why}`);
      gone.push(s);
    } catch {
      // already gone (another write's check removed it)
    }
  }
  return gone;
}
