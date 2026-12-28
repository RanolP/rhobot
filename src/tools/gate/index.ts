import type { NeutralTool } from "../../threads/tool-def.ts";
import { resultSize } from "../../threads/tool-result.ts";

/** Tools that act outside rhobot (the chat, Jira, a deploy, a login): a read-only turn (AgentTools.readOnly) keeps them listed but refuses them. */
export const OUTWARD_TOOLS: ReadonlySet<string> = new Set([
  "start_message", "send_message", "pin_message", "topic_manage", "progress", "send_file", "send_chart", "send_blocks", "react", "send_sticker",
  "request_input", "request_decision", "show_ui", "mcp_login", "mcp_server_add", "mcp_confirm", "secret_request", "remote_task", "code_task", "code_send", "code_ship", "github_issues",
  "jira_comment_add", "jira_move", "jira_edit_apply", "self_deploy", "self_deploy_withdraw", "inbox_resolve", "revng", "revng_file", "mail_unsubscribe", "tts_batch",
]);

type Row = { threadId?: string; tool: string; ms: number; ok: boolean; input?: string; error?: string; sandbox?: unknown; chars?: number; images?: number };

/** What stands between the agent and its tools in one run. */
export type Gates = {
  threadId?: string | undefined;
  /** Takes a row per call that passed the gates, with what preview keeps of its input. */
  record?: ((row: Row) => void) | undefined;
  preview(tool: string, args: unknown): string | undefined;
  /** Why these arguments may not go to this tool (src/guard/outbound.ts); undefined when they may. */
  refusal(tool: string, args: unknown): string | undefined;
  /** Why this turn may only read; undefined when it may act. */
  readOnly?: string | undefined;
  /** The tools whose calls are judged against the conversation (src/guard/intent.ts), and why one is held. */
  hold?: { tools: ReadonlySet<string>; refusal(tool: string, args: unknown): Promise<string | undefined> } | undefined;
};

/** The same tools in the same order, each behind the gates. A refused call never runs and is not recorded. */
export function gated(tools: readonly NeutralTool[], { threadId, record, preview, refusal, readOnly, hold }: Gates): NeutralTool[] {
  return tools.map((tool) => {
    const run = record === undefined ? tool.run : timed(tool, record, preview, threadId);
    // send_file's path is read only by the interface, so its content is not seen here.
    const clean = (args: unknown) => {
      const why = refusal(tool.name, args);
      if (why !== undefined) throw new Error(why);
      return run(args);
    };
    if (readOnly !== undefined) return OUTWARD_TOOLS.has(tool.name) ? { ...tool, run: () => { throw new Error(`${tool.name} refused: ${readOnly}`); } } : { ...tool, run: clean };
    if (hold === undefined || !hold.tools.has(tool.name)) return { ...tool, run: clean };
    return { ...tool, run: async (args) => {
      const why = await hold.refusal(tool.name, args);
      if (why !== undefined) throw new Error(why);
      return clean(args);
    } };
  });
}

/** Records each call of t (observability): time, outcome, result size, the head of an error, and for code_run its sandbox usage. Never changes the result. */
const timed = (t: NeutralTool, record: (row: Row) => void, preview: Gates["preview"], threadId: string | undefined) => async (args: unknown): Promise<unknown> => {
  const started = Date.now();
  const input = preview(t.name, args);
  const note = (ok: boolean, extra: Pick<Row, "error" | "sandbox" | "chars" | "images">) => {
    try {
      record({ ...(threadId === undefined ? {} : { threadId }), tool: t.name, ms: Date.now() - started, ok, ...(input === undefined ? {} : { input }), ...extra });
    } catch {
      // A ledger failure never fails the tool.
    }
  };
  try {
    const value = await t.run(args);
    const size = resultSize(value);
    if (t.name === "code_run" && typeof value === "object" && value !== null) {
      const v = value as Record<string, unknown>;
      const failed = typeof v["error"] === "string";
      note(!failed, { ...size, ...(failed ? { error: String(v["error"]).slice(0, 300) } : {}), sandbox: { ...(typeof v["usage"] === "object" && v["usage"] !== null ? v["usage"] : {}), ...(typeof v["kind"] === "string" ? { kind: v["kind"] } : {}) } });
    } else note(true, size);
    return value;
  } catch (error) {
    note(false, { error: (error instanceof Error ? error.message : String(error)).slice(0, 300) });
    throw error;
  }
};
