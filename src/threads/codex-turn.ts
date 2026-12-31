import type { ThreadEvent } from "@openai/codex-sdk";
import type { AgentBackend } from "./agent-thread.ts";

/** The Codex items that are work being done; the others (reasoning, messages, the todo list) are the model's own output. */
const CODEX_CALLS = new Set(["command_execution", "mcp_tool_call", "file_change", "web_search"]);

/**
 * Reads one Codex turn to its end, or to the suspension point a suspend asks for. Codex reports a call's end before its result
 * is surely in the session file, so the point is the model's next output after it: by then the model has read the result.
 */
export async function followCodexTurn(events: AsyncIterable<ThreadEvent>, stop: () => void, suspendable?: Parameters<AgentBackend["run"]>[0]["suspendable"], called?: (tool: string) => void): Promise<{ text: string; usage: unknown; suspended?: "clean" | "cut" }> {
  const open = new Map<string, number>();
  let settled = true; // no result waits to be read by the model
  let started = false; // the model has put something out, so the prompt is in the session
  let asked = false;
  let suspended: "clean" | "cut" | undefined;
  let text = "";
  let usage: unknown;
  const tryStop = () => {
    if (!asked || suspended !== undefined || open.size > 0 || !settled) return;
    suspended = started ? "clean" : "cut";
    stop();
  };
  suspendable?.(() => { asked = true; tryStop(); }, () => (open.size === 0 ? undefined : Math.min(...open.values())));
  try {
    for await (const event of events) {
      if (event.type === "turn.failed") throw new Error(event.error.message);
      if (event.type === "turn.completed") {
        usage = event.usage;
        suspended = undefined; // it ended before the stop reached it
        break;
      }
      if (event.type !== "item.started" && event.type !== "item.updated" && event.type !== "item.completed") continue;
      const { item } = event;
      started = true;
      if (CODEX_CALLS.has(item.type)) {
        if (!open.has(item.id)) {
          open.set(item.id, Date.now());
          // rhobot's own tools are written down where they run.
          if (item.type !== "mcp_tool_call") called?.(item.type);
          else if (item.server !== "rhobot") called?.(`${item.server}__${item.tool}`);
        }
        if (event.type === "item.completed") {
          open.delete(item.id);
          settled = false;
        }
        continue;
      }
      if (event.type === "item.completed" && item.type === "agent_message") text = item.text;
      if (item.type === "agent_message" || item.type === "reasoning") {
        settled = true;
        // The answer itself is the turn's end: let it finish instead of asking for it again.
        if (item.type === "reasoning") tryStop();
      }
    }
  } catch (error) {
    if (suspended === undefined) throw error;
  }
  return suspended === undefined ? { text, usage } : { text: "", usage, suspended };
}
