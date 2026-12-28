import type { Event } from "../orchestrator/event.ts";
import { EXTERNAL_EVENTS } from "../supervisor/tier.ts";
import type { TranscriptEntry } from "./transcript.ts";

// How an event reads as conversation text. Apart from the archive (transcript.ts), so the orchestrator and the thread, which
// only need the words, do not load the store.

export const MAX_TEXT = 4000;
/** What someone wrote (a message, a background task's result) is kept far longer than a payload dumped as JSON. */
const MAX_BODY = 40_000;
export const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

export const USER_MESSAGE_TYPES = new Set(["telegram.message", "webchat.message", "slack.message", "discord.message"]);
export const USER_ANSWER_TYPES = new Set(["user.input", "user.decision"]);

/** The text an event stands for: its payload.text (with sticker, file and reply hints), or its payload as JSON; a batch joins its members. */
export function eventText(event: Pick<Event, "type" | "payload">): string {
  const p = event.payload;
  if (event.type === "batch" && typeof p === "object" && p !== null && Array.isArray((p as { events?: unknown }).events)) {
    return ((p as { events: Pick<Event, "type" | "payload">[] }).events).map((e) => `[${e.type}] ${eventText(e)}`).join("\n");
  }
  if (typeof p === "string") return clip(p, MAX_BODY);
  if (typeof p !== "object" || p === null) return "";
  const o = p as Record<string, unknown>;
  const parts: string[] = [];
  const sticker = o["sticker"] as { emoji?: unknown } | undefined;
  const file = o["file"] as { fileName?: unknown; kind?: unknown } | undefined;
  const reply = o["replyTo"] as { text?: unknown } | undefined;
  if (typeof reply === "object" && reply !== null && typeof reply.text === "string" && reply.text !== "") parts.push(`(답장 대상: ${clip(reply.text, 200)})`);
  if (typeof sticker === "object" && sticker !== null) parts.push(`[스티커${typeof sticker.emoji === "string" ? ` ${sticker.emoji}` : ""}]`);
  if (typeof file === "object" && file !== null) parts.push(`[파일 ${typeof file.fileName === "string" ? file.fileName : String(file.kind ?? "")}]`);
  if (event.type === "reaction" && typeof o["emoji"] === "string") parts.push(`[반응 ${o["emoji"]}]`);
  const request = o["request"] as { options?: unknown } | undefined;
  if (typeof o["text"] === "string" && o["text"] !== "") parts.push(o["text"]);
  if (typeof request === "object" && request !== null && Array.isArray(request.options)) parts.push(`[선택지: ${request.options.join(" / ")}]`);
  if (parts.length === 0) return clip(JSON.stringify(p) ?? "", MAX_TEXT);
  return clip(parts.join(" "), MAX_BODY);
}

/**
 * One line of the conversation quoted into the session a handoff opens. Only the user's own words carry the user's name. A
 * third party's text (a feed title, a mail) is named but not quoted: incomingTypes stops counting it at the handoff because
 * it is out of context, and quoting it here would bring it back without its mark.
 */
export function handoffLine(e: Pick<TranscriptEntry, "direction" | "type" | "text" | "eventId">): string {
  if (e.direction === "out") return `나: ${e.text.slice(0, 400)}`;
  const types = e.type === "batch" ? [...e.text.matchAll(/^\[([\w.]+)\] /gm)].map((m) => m[1]!) : [e.type];
  if (types.some((t) => EXTERNAL_EVENTS.has(t))) return `이벤트 ${[...new Set(types)].join(", ")}: (외부 글이라 옮기지 않음, 원문은 recall around ${e.eventId})`;
  const user = types.length > 0 && types.every((t) => USER_MESSAGE_TYPES.has(t) || USER_ANSWER_TYPES.has(t));
  return `${user ? "사용자" : `이벤트 ${e.type}`}: ${e.text.slice(0, 400)}`;
}
