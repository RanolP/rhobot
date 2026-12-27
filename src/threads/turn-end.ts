/** The final text of a turn with nothing to tell the user. An empty end is no way to say so: the SDK answers it with a "no visible
 * output" nag, and turnFinished cannot tell it from a cut turn. This line is what the model writes there by itself. */
export const QUIET_END = "No response requested.";

/** The Stop hook's verdict: a turn that ends in text the user cannot see, without a user-facing tool call, is sent back once per turn;
 * QUIET_END says the silence is meant. stop_hook_active alone does not bound it: after an SDK nag (see QUIET_END) a stop comes with
 * stop_hook_active false again, so blocked (this turn was already sent back) does. */
export function stopDecision(input: { lastText: string | undefined; reached: boolean; active: boolean; blocked?: boolean }): { decision: "block"; reason: string } | undefined {
  const text = (input.lastText ?? "").trim();
  if (input.active || input.blocked === true || input.reached || text === "" || text === QUIET_END) return undefined;
  return { decision: "block", reason: `최종 응답 텍스트는 사용자에게 보이지 않는다. 전할 말이 있으면 start_message를 호출한 뒤 send_message(또는 show_ui)로 보내고, 전할 말이 없으면 다른 말 없이 "${QUIET_END}" 한 줄로 끝내라.` };
}

/** The log line for a request the model's safeguards refused: retried on another model (which then answers in its place), or the turn
 * ended there. Either way the turn otherwise looks ordinary, so the log is the only trace. Worded for Stress to count: "refused" is a
 * failure, a line that starts with "turn of" lost its work. undefined for any other message. */
export function refusalLine(threadId: string, message: { type: string; subtype?: string; original_model?: string; fallback_model?: string; api_refusal_category?: string | null }): string | undefined {
  if (message.type !== "system") return undefined;
  const why = `category ${message.api_refusal_category ?? "unknown"}`;
  if (message.subtype === "model_refusal_fallback") return `model refused (thread ${threadId}): ${message.original_model} → ${message.fallback_model}, ${why}`;
  if (message.subtype === "model_refusal_no_fallback") return `turn of ${threadId} refused by ${message.original_model}, no fallback, ${why}`;
  return undefined;
}
