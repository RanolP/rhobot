import type { CodeChannelRequest } from "../interfaces/slack.ts";
import type { Event } from "../orchestrator/event.ts";
import type { AgentTools } from "./agent-thread.ts";

/** open_code_channel for a turn someone's mention opened: not in a code channel already, nor on talk nobody addressed to the bot. */
export function codeChannelTool(event: Pick<Event, "type" | "payload">, open: (request: CodeChannelRequest) => Promise<{ channel: string }>): Pick<AgentTools, "openCodeChannel"> {
  const p = (event.payload ?? {}) as Record<string, unknown>;
  const { channel, messageId, threadTs, asker } = p;
  if (event.type !== "slack.mention" || p["codeChannel"] === true || p["chatter"] === true || p["loungeNews"] === true || typeof channel !== "string" || typeof messageId !== "string") return {};
  return {
    openCodeChannel: (name, brief) =>
      open({ channel, messageId, name, brief, ...(typeof threadTs === "string" ? { threadTs } : {}), ...(typeof asker === "string" ? { asker } : {}), ...(p["askerIsOwner"] === true ? { askerIsOwner: true } : {}) }),
  };
}
