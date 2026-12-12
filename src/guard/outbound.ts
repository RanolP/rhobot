import { SECRETS } from "../supervisor/tree-guard.ts";

/**
 * Credential gate on what tools send out or keep. Rules in the prompt do not stop a determined extraction (adaptive
 * attacks break every model-side defense), so the check sits in code on the arguments, and matches short exact
 * secrets (tokens, keys) rather than the prompt body, which a long-text filter cannot hold (spacing or ciphering beats it).
 * Memory writes are gated too: a credential kept in memory is one recall away from any later message.
 */
export const OUTBOUND_GATED: ReadonlySet<string> = new Set([
  // the chat
  "send_message", "send_file", "send_widget", "show_ui", "show_widget", "request_input", "request_decision", "progress", "topic_manage",
  // places other people or services read
  "jira_comment_add", "jira_edit_queue", "code_ship", "code_task", "code_send", "code_review", "remote_task", "remote_send", "watch_add", "delegate_task",
  // memory, which every thread recalls and shows
  "memory_write", "memory_block_append", "memory_block_replace", "memory_block_rethink", "skill_write", "skill_patch", "agenda_add", "agenda_assess",
]);

const mask = (s: string) => `${s.slice(0, 4)}…`;

/** Credential-shaped strings in args that tool would send or keep, each as `what (masked)`; empty when it may go. */
export function outboundOffenders(tool: string, args: unknown): string[] {
  if (!OUTBOUND_GATED.has(tool)) return [];
  let text: string;
  try {
    text = typeof args === "string" ? args : JSON.stringify(args) ?? "";
  } catch {
    return [];
  }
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
