import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { JsonlFile } from "../durable/journal.ts";
import type { Event } from "../orchestrator/event.ts";
import { EXTERNAL_EVENTS } from "../supervisor/tier.ts";

/**
 * One line of a thread's conversation as the user and the agent saw it: an event delivered to the thread ("in") or one the
 * thread raised ("out"), reduced to text. Kept outside every session, so what a compaction or handoff dropped can be recalled.
 */
export type TranscriptEntry = {
  at: string; threadId: string; direction: "in" | "out"; type: string; eventId: string; text: string;
  /** The chat message id(s) on the interface: an incoming message's own, or what a sent one got (from its receipt line). */
  messageIds?: number[];
  /** The message an incoming one replied to. */
  replyTo?: number;
  /** The request (request_decision, request_input) an out entry asked: the answer event names only this id. */
  requestId?: string;
  /** An out message that only showed the work's progress (a draft replaced by the next one), not an answer. */
  progress?: true;
};

/** A later line for an out entry: the message ids its delivery got. Merged into the entry on read. */
type ReceiptLine = { receipt: true; eventId: string; messageIds: number[] };

/** An incoming event's own message id and the one it replied to (Telegram payload.messageId, payload.replyTo.messageId). */
function idsOf(event: Pick<Event, "payload">): Pick<TranscriptEntry, "messageIds" | "replyTo"> {
  const p = event.payload;
  if (typeof p !== "object" || p === null) return {};
  const o = p as Record<string, unknown>;
  const reply = o["replyTo"];
  const replyTo = typeof reply === "number" ? reply : typeof reply === "object" && reply !== null && typeof (reply as Record<string, unknown>)["messageId"] === "number" ? (reply as Record<string, number>)["messageId"] : undefined;
  return { ...(typeof o["messageId"] === "number" ? { messageIds: [o["messageId"]] } : {}), ...(replyTo === undefined ? {} : { replyTo }) };
}

/** Housekeeping events that are not conversation (idle compaction and handoff wakes). */
export const TRANSCRIPT_SKIP = new Set(["thread.idle"]);

const SENT_WINDOW_MS = 12 * 3_600_000;
const MAX_TEXT = 4000;
/** What someone wrote (a message, a background task's result) is kept far longer than a payload dumped as JSON. */
const MAX_BODY = 40_000;
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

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

/** A search bound in the archive's own form (UTC ISO), so a bound given with another offset compares by time, not by letters. */
function utcBound(bound: string | undefined): string | undefined {
  if (bound === undefined) return undefined;
  const t = Date.parse(bound);
  if (Number.isNaN(t)) throw new Error(`since/until must be ISO times: ${bound}`);
  return new Date(t).toISOString();
}

export type RecallQuery = {
  /** Words that must all appear (case-insensitive); empty or absent: every entry. */
  query?: string;
  /** One thread; absent: every thread. */
  threadId?: string;
  /** ISO bounds on the entry time, inclusive; any offset (none: the host's time zone). */
  since?: string;
  until?: string;
  /** The entries around this event id (radius each side) instead of a search. */
  around?: string;
  radius?: number;
  limit?: number;
};

/** <dir>/<threadId>.jsonl per thread, append-only; never archived, so ended threads stay searchable. */
export class Transcript {
  readonly #dir: string;
  readonly #files = new Map<string, { file: JsonlFile; seen: Set<string> }>();

  constructor(dir: string) {
    this.#dir = dir;
  }

  #valid(threadId: string): boolean {
    return /^[A-Za-z0-9_-]+$/.test(threadId);
  }

  #handle(threadId: string) {
    let h = this.#files.get(threadId);
    if (!h) {
      const file = new JsonlFile(join(this.#dir, `${threadId}.jsonl`));
      const seen = new Set((file.read(() => {}) as Partial<TranscriptEntry>[]).map((e) => `${e.direction}:${e.eventId}`));
      h = { file, seen };
      this.#files.set(threadId, h);
    }
    return h;
  }

  /**
   * Where the thread's current session began (ISO; its latest handoff), set once the thread registry exists. A handoff starts
   * a session from its document alone, so what earlier sessions read is no longer in context.
   */
  #sessionStart: (threadId: string) => string | undefined = () => undefined;

  sessionStartFrom(lookup: (threadId: string) => string | undefined): void {
    this.#sessionStart = lookup;
  }

  /**
   * The event types the thread's current session received (since its latest handoff; since must be passed to override), a
   * batch counted by its members ("[type] …" lines). Third-party text read before a handoff is out of the new session's context.
   */
  incomingTypes(threadId: string, since: string | undefined = this.#sessionStart(threadId)): Set<string> {
    const types = new Set<string>();
    if (!this.#valid(threadId) || !this.has(threadId)) return types;
    for (const e of this.#read(threadId)) {
      if (e.direction !== "in") continue;
      if (since !== undefined && e.at < since) continue;
      if (e.type !== "batch") types.add(e.type);
      else for (const m of e.text.matchAll(/^\[([\w.]+)\] /gm)) if (m[1] !== undefined) types.add(m[1]);
    }
    return types;
  }

  has(threadId: string): boolean {
    return existsSync(join(this.#dir, `${threadId}.jsonl`));
  }

  /** Records an event of the thread once (a redelivery is a no-op); housekeeping types are skipped. */
  record(threadId: string, direction: "in" | "out", event: Event): void {
    if (!this.#valid(threadId) || TRANSCRIPT_SKIP.has(event.type)) return;
    const h = this.#handle(threadId);
    const key = `${direction}:${event.id}`;
    if (h.seen.has(key)) return;
    // An out event's payload.messageId is the message it acts on (a reaction, a pin), not its own: its ids come by receipt().
    const ids = idsOf(event);
    const own = direction === "in" ? ids : ids.replyTo === undefined ? {} : { replyTo: ids.replyTo };
    const asked = direction === "out" ? (event.payload as { request?: { id?: unknown } } | null | undefined)?.request?.id : undefined;
    const progress = direction === "out" && (event.payload as { progress?: unknown } | null | undefined)?.progress !== undefined;
    const entry: TranscriptEntry = { at: event.createdAt, threadId, direction, type: event.type, eventId: event.id, text: eventText(event), ...own, ...(typeof asked === "string" ? { requestId: asked } : {}), ...(progress ? { progress } : {}) };
    h.file.append(entry);
    h.seen.add(key);
  }

  /** The message ids an out event got once delivered; appended as its own line (the file stays append-only) and merged on read. */
  receipt(threadId: string, eventId: string, messageIds: number[]): void {
    if (!this.#valid(threadId) || messageIds.length === 0) return;
    const line: ReceiptLine = { receipt: true, eventId, messageIds };
    this.#handle(threadId).file.append(line);
  }

  #read(threadId: string): TranscriptEntry[] {
    const lines = new JsonlFile(join(this.#dir, `${threadId}.jsonl`)).read(() => {}) as (TranscriptEntry | ReceiptLine)[];
    const receipts = new Map<string, number[]>();
    for (const l of lines) if ("receipt" in l && l.receipt === true && Array.isArray(l.messageIds)) receipts.set(l.eventId, l.messageIds);
    return (lines.filter((e) => !("receipt" in e) && typeof e.text === "string" && typeof e.at === "string") as TranscriptEntry[])
      .map((e) => (e.direction === "out" && receipts.has(e.eventId) ? { ...e, messageIds: receipts.get(e.eventId)! } : e));
  }

  /** The question a request put to the user in this thread, with its options, however long ago; undefined when none is recorded. */
  question(threadId: string, requestId: string): string | undefined {
    if (!this.#valid(threadId) || !this.has(threadId)) return undefined;
    return this.#read(threadId).findLast((e) => e.direction === "out" && e.requestId === requestId)?.text;
  }

  /**
   * What every thread sent to the user's Telegram chat (only its deliveries leave message ids) since they last wrote or
   * answered there, oldest first, questions included (requestId). An answer given in a thread that never delivered there
   * (the panel) is not a word in this chat. Looks back SENT_WINDOW_MS at most.
   */
  sentSinceUser(now = Date.now()): TranscriptEntry[] {
    const from = now - SENT_WINDOW_MS;
    const since = new Date(from).toISOString();
    const recent = this.#threads()
      .filter((id) => statSync(join(this.#dir, `${id}.jsonl`)).mtimeMs >= from)
      .flatMap((id) => {
        const entries = this.#read(id);
        const here = entries.some((e) => e.direction === "out" && e.messageIds !== undefined);
        return entries.filter((e) => e.at >= since && (here || !USER_ANSWER_TYPES.has(e.type)));
      });
    const spoke = recent.reduce((at, e) => (e.direction === "in" && (e.type === "telegram.message" || USER_ANSWER_TYPES.has(e.type)) && e.at > at ? e.at : at), "");
    return recent
      .filter((e) => e.direction === "out" && e.type === "message" && e.messageIds !== undefined && e.at > spoke)
      .sort((a, b) => a.at.localeCompare(b.at));
  }

  #threads(): string[] {
    if (!existsSync(this.#dir)) return [];
    return readdirSync(this.#dir).filter((n) => n.endsWith(".jsonl")).map((n) => n.slice(0, -".jsonl".length));
  }

  /**
   * Search: entries holding every word, newest first, up to limit (default 20, at most 100), each text clipped around the
   * first match. With around: the entries of that event's thread within radius (default 5) of it, oldest first: that event
   * whole, its neighbours up to MAX_TEXT.
   */
  search(q: RecallQuery): TranscriptEntry[] {
    const ids = q.threadId !== undefined ? (this.#valid(q.threadId) ? [q.threadId] : []) : this.#threads();
    if (q.around !== undefined) {
      const radius = Math.max(0, Math.min(q.radius ?? 5, 30));
      for (const id of ids) {
        const all = this.#read(id);
        const i = all.findIndex((e) => e.eventId === q.around);
        if (i >= 0) return all.slice(Math.max(0, i - radius), i + radius + 1).map((e) => (e.eventId === q.around ? e : { ...e, text: clip(e.text, MAX_TEXT) }));
      }
      return [];
    }
    const since = utcBound(q.since);
    const until = utcBound(q.until);
    const words = (q.query ?? "").toLowerCase().split(/\s+/).filter((w) => w !== "");
    const limit = Math.max(1, Math.min(q.limit ?? 20, 100));
    const hits: { e: TranscriptEntry; n: number; exact: boolean }[] = [];
    // A bare number is most often a chat message id: that message and its replies come first, and in texts it counts only as a
    // number of its own, not as digits inside a longer id.
    const bare = words.length === 1 && /^\d+$/.test(words[0]!) ? words[0]! : undefined;
    const alone = bare === undefined ? undefined : new RegExp(`(?<!\\d)${bare}(?!\\d)`);
    for (const id of ids) {
      for (const e of this.#read(id)) {
        if (since !== undefined && e.at < since) continue;
        if (until !== undefined && e.at > until) continue;
        // Message ids are searchable too: a query of a bare id finds the message and its replies.
        const hay = `${e.type} ${e.text} ${(e.messageIds ?? []).join(" ")} ${e.replyTo ?? ""}`.toLowerCase();
        const exact = bare !== undefined && [...(e.messageIds ?? []), e.replyTo].some((id) => String(id) === bare);
        if (exact || (alone === undefined ? words.every((w) => hay.includes(w)) : alone.test(hay))) hits.push({ e, n: hits.length, exact });
      }
    }
    // Newest first; entries of the same millisecond keep their file order, reversed.
    hits.sort((a, b) => Number(b.exact) - Number(a.exact) || b.e.at.localeCompare(a.e.at) || b.n - a.n);
    return hits.slice(0, limit).map(({ e }) => ({ ...e, text: snippet(e.text, words[0]) }));
  }

  /**
   * Response latency as the user felt it, from user chat messages since `since` (all chats, and byChannel per chat): ack (first anything back in the thread: a
   * reaction, a progress draft or an answer) and reply (first answer back: a message, file or sticker, not a progress
   * draft), p50/p90 in seconds, and how many got no answer before the user spoke again (or by now). A burst of messages before any answer counts from its first one.
   */
  latency(since: string): unknown {
    type Stats = { messages: number; unanswered: number; ack: number[]; reply: number[]; done: number[] };
    const stats = (): Stats => ({ messages: 0, unanswered: 0, ack: [], reply: [], done: [] });
    const total = stats();
    // Each chat (telegram, webchat, slack, discord) is its own user-facing surface with its own speed: kept apart too.
    const channels = new Map<string, Stats>();
    const slowest: { threadId: string; channel: string; at: string; replySec: number }[] = [];
    for (const id of this.#threads()) {
      const all = this.#read(id).filter((e) => e.at >= since).sort((a, b) => a.at.localeCompare(b.at));
      let open: { at: number; iso: string; acked: boolean; channel: string } | undefined;
      // The task a burst asked for runs until the last message back before the user speaks again: the first reply is often
      // only an acknowledgement, and the result (or a deploy outcome) comes later.
      let task: { at: number; last?: number; channel: string } | undefined;
      const add = (channel: string, f: (s: Stats) => void) => {
        f(total);
        let s = channels.get(channel);
        if (s === undefined) channels.set(channel, (s = stats()));
        f(s);
      };
      const finish = () => {
        if (task?.last !== undefined) {
          const sec = (task.last - task.at) / 1000;
          add(task.channel, (s) => s.done.push(sec));
        }
        task = undefined;
      };
      const close = () => {
        if (open !== undefined) add(open.channel, (s) => s.unanswered++);
        open = undefined;
      };
      for (const e of all) {
        const t = Date.parse(e.at);
        if (e.direction === "in" && USER_MESSAGE_TYPES.has(e.type)) {
          const channel = e.type.split(".")[0]!;
          add(channel, (s) => s.messages++);
          if (open === undefined) {
            finish();
            task = { at: t, channel };
            open = { at: t, iso: e.at, acked: false, channel };
          }
          continue;
        }
        const answer = e.direction === "out" && ANSWER_TYPES.has(e.type) && e.progress !== true;
        if (answer && task !== undefined) task.last = t;
        if (e.direction !== "out" || open === undefined) continue;
        const o = open;
        if (!o.acked) {
          add(o.channel, (s) => s.ack.push((t - o.at) / 1000));
          o.acked = true;
        }
        if (answer) {
          const sec = (t - o.at) / 1000;
          add(o.channel, (s) => s.reply.push(sec));
          slowest.push({ threadId: id, channel: o.channel, at: o.iso, replySec: Math.round(sec) });
          open = undefined;
        }
      }
      close();
      finish();
    }
    slowest.sort((a, b) => b.replySec - a.replySec);
    const view = (s: Stats) => ({ userMessages: s.messages, conversations: s.reply.length + s.unanswered, unanswered: s.unanswered, ackSec: percentiles(s.ack), replySec: percentiles(s.reply), doneSec: percentiles(s.done) });
    return { ...view(total), byChannel: Object.fromEntries([...channels].map(([k, s]) => [k, view(s)])), slowest: slowest.slice(0, 5) };
  }
}

const USER_MESSAGE_TYPES = new Set(["telegram.message", "webchat.message", "slack.message", "discord.message"]);
const USER_ANSWER_TYPES = new Set(["user.input", "user.decision"]);
/** What a thread sends that answers the user by itself (a reaction only acknowledges). */
const ANSWER_TYPES = new Set(["message", "file", "sticker"]);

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

function percentiles(xs: number[]): { n: number; p50?: number; p90?: number; max?: number } {
  if (xs.length === 0) return { n: 0 };
  const s = [...xs].sort((a, b) => a - b);
  const at = (q: number) => Math.round(s[Math.min(s.length - 1, Math.floor(q * s.length))]! * 10) / 10;
  return { n: s.length, p50: at(0.5), p90: at(0.9), max: at(1) };
}

/** About 600 characters of text, centred on the first occurrence of word. */
function snippet(text: string, word: string | undefined, size = 600): string {
  if (text.length <= size) return text;
  const at = word === undefined ? -1 : text.toLowerCase().indexOf(word);
  const start = at < 0 ? 0 : Math.max(0, Math.min(at - size / 3, text.length - size));
  return `${start > 0 ? "…" : ""}${text.slice(start, start + size)}${start + size < text.length ? "…" : ""}`;
}
