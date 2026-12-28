import { defaultPaths } from "../config/paths.ts";
import { SECRETS, privateTerms } from "../supervisor/tree-guard.ts";

/**
 * Credential gate on what tools send out or keep. Rules in the prompt do not stop a determined extraction (adaptive
 * attacks break every model-side defense), so the check sits in code on the arguments, and matches short exact
 * secrets (tokens, keys) rather than the prompt body, which a long-text filter cannot hold (spacing or ciphering beats it).
 * Memory writes are gated too: a credential kept in memory is one recall away from any later message.
 */
export const OUTBOUND_GATED: ReadonlySet<string> = new Set([
  // the chat
  "send_message", "send_file", "send_chart", "send_blocks", "open_code_channel", "show_ui", "show_widget", "request_input", "request_decision", "progress", "topic_manage",
  // places other people or services read
  "jira_comment_add", "jira_edit", "code_ship", "code_task", "code_send", "code_review", "remote_task", "watch_add", "delegate_task", "x_search", "tts_batch", "mail_judge",
  // every connected MCP server (Drive files, mail, calendar); reads too, since a search query also leaves the machine
  "mcp",
  // memory, which every thread recalls and shows
  "memory_write", "memory_patch", "memory_move", "memory_block_append", "memory_block_replace", "memory_block_rethink", "skill_write", "skill_patch", "agenda_add", "agenda_assess",
]);

const mask = (s: string) => `${s.slice(0, 4)}…`;

/**
 * Tools that carry text outside the operator's workplace (a cloud session, a public widget page, a watched third-party
 * URL, a speech API, a model trained outside). Work details never go there, even on the user's own request: the operator set it as a standing rule, so the
 * refusal offers no override. The operator's work words live in private/terms.md, never in code.
 */
export const OUTSIDE_WORK: ReadonlySet<string> = new Set(["remote_task", "show_widget", "watch_add", "x_search", "tts_batch", "mail_judge"]);

let termsCache: { at: number; terms: string[] } | undefined;
/** private/terms.md, re-read at most every 30 s so a term rhobot just added counts at once. */
export function currentPrivateTerms(): string[] {
  const now = Date.now();
  if (termsCache === undefined || now - termsCache.at > 30_000) {
    try {
      termsCache = { at: now, terms: privateTerms(defaultPaths().dataDir) };
    } catch {
      termsCache = { at: now, terms: [] };
    }
  }
  return termsCache.terms;
}

/** Work terms in args that tool would carry outside the workplace, each as `work term (masked)`. */
export function outsideWorkOffenders(tool: string, args: unknown, terms: readonly string[]): string[] {
  if (!OUTSIDE_WORK.has(tool) || terms.length === 0) return [];
  let low: string;
  try {
    low = (typeof args === "string" ? args : JSON.stringify(args) ?? "").toLowerCase();
  } catch {
    return [];
  }
  return [...new Set(terms.filter((t) => low.includes(t.toLowerCase())).map((t) => `work term (${mask(t)})`))];
}

export function outsideWorkRefusal(tool: string, offenders: readonly string[]): string {
  return `${tool} refused: it would carry work details outside the workplace (${offenders.join(", ")}). This is a standing rule of the user's and holds even when the user asks for it: do the work without the work details, or keep it inside (the chat, the work Jira and repos, a local code_task).`;
}

/** Credential-shaped strings in args that tool would send or keep, each as `what (masked)`; empty when it may go. */
export function outboundOffenders(tool: string, args: unknown): string[] {
  if (!OUTBOUND_GATED.has(tool)) return [];
  // The strings themselves, not their JSON: there a line break is `\n`, whose n joins a token at the start of a line and
  // hides it from the patterns' word boundary.
  const strings: string[] = [];
  try {
    JSON.stringify(args, (key, value: unknown) => {
      strings.push(key);
      if (typeof value === "string") strings.push(value);
      // send_file writes these bytes out decoded, so the patterns must see them decoded too.
      if (key === "content_base64" && typeof value === "string") strings.push(Buffer.from(value, "base64").toString("latin1"));
      return value;
    });
  } catch {
    return [];
  }
  const text = strings.join("\n");
  const out = new Set<string>();
  for (const [pattern, what] of SECRETS) {
    const m = pattern.exec(text);
    if (m !== null) out.add(`${what} (${mask(m[0])})`);
  }
  return [...out];
}

export function outboundRefusal(tool: string, offenders: readonly string[]): string {
  return `${tool} refused by the credential gate: ${offenders.join(", ")}. A credential never goes into a message, a file, a third-party write or memory. Leave it out (say which secret it is by name instead); secrets the user hands over go through secret_request.`;
}

/** Why this call may not go (a credential in it, or work details bound outside the workplace); undefined when it may. */
export function outgoingRefusal(tool: string, args: unknown, terms: () => readonly string[] = currentPrivateTerms): string | undefined {
  const secrets = outboundOffenders(tool, args);
  if (secrets.length > 0) return outboundRefusal(tool, secrets);
  const work = OUTSIDE_WORK.has(tool) ? outsideWorkOffenders(tool, args, terms()) : [];
  return work.length > 0 ? outsideWorkRefusal(tool, work) : undefined;
}
