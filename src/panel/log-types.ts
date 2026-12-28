import type { NewsCard } from "../news/cards.ts";
import type { Layer } from "./deploy.ts";

/**
 * What the server sends for a conversation: data only, never HTML. The page (app/messages.tsx) decides how each item looks.
 * Every item has an id that is stable across reads, so the page keeps the row it already drew for it.
 */
export type Field = { k: string; v: string };
export type Tone = "add" | "change" | "remove";

/** One tool call in words: what it does (title), the thing it acts on (target), and what came back when that is worth reading. */
export type Step = { icon: string; title: string; target?: string; preview?: string; result?: string; shot?: string; mark?: string; tone?: Tone; chips?: string[]; fields: Field[] };
/** A file a run of code tools touched: whether it was read, and the lines its edits added and removed. */
export type FileRow = { name: string; path: string; read: boolean; plus: number; minus: number; tone?: Tone; edits: Field[] };
/** Consecutive calls that work on one thing: the steps, the files by folder (code edits), then the other commands. */
export type CallGroup = { icon: string; title: string; count: number; steps: Step[]; dirs?: { dir: string; files: FileRow[] }[]; after?: Step[] };

/** An event nobody wrote (a feed item, a finished job): its title, link and fields, and the payload as JSON. */
export type EventCard = { title?: string; link?: string; fields: Field[]; raw: string };
/** A stretch of a one-line text; hint reads as content, code as code. */
export type Part = { t: string; as?: "code" | "hint" };
export type SysDetail = { text?: string; list?: string[]; pre?: string };
/** A self-deploy approval. below: the stack's lower layers, newest first, whose own cards were folded into this one. */
export type DeployCard = { head: string; body: string; fields: [string, string][]; below?: { line: string; fields: [string, string][] }[] };
export type ThreadRef ={ id: string; title: string };

export type Item = { id: string } & (
  | { kind: "day"; at: string }
  /** format: telegram = the thread's own HTML subset, user = typed text with mentions, markdown = an outside agent's words. said: rhobot's own message in a thread with a read mark, so it can be unread. */
  | { kind: "msg"; side: "in" | "out"; said?: true; at?: string; type?: string; text?: string; format: "telegram" | "user" | "markdown"; images: string[]; files: string[]; download?: { name: string; href: string; video?: string; still?: string; stream?: string }; reacts: string[]; origin?: ThreadRef & { moved: boolean }; deploy?: DeployCard; cards?: { list: NewsCard[]; seen: number }; event?: EventCard }
  | { kind: "sys"; at: string; type: string; parts: Part[]; tone?: "ok" | "bad" | "warn"; moved?: ThreadRef; from?: ThreadRef; text?: string; detail?: SysDetail; event?: EventCard }
  | { kind: "usage"; at: string; ratio: number }
  | { kind: "calls"; count: number; failed: number; groups: CallGroup[] }
  /** A coding task this thread handed out: its own tool calls. recent: the last few, set while it runs (the row sits at the end of the log then, and above its report once done). */
  | { kind: "job"; title: string; startedAt: string; recent?: Step[]; progress?: { at: string; text: string }; count: number; failed: number; groups: CallGroup[] }
  | { kind: "handoff"; state: "running" | "done" | "failed" }
  /** window: the name of the canvas window it is shown in. rev: see Surface (a2ui.ts); none for a sample, whose values are kept nowhere. */
  | { kind: "surface"; surface: string; window?: string; rev?: number; components: unknown[]; dataModel: unknown }
  | { kind: "note"; text: string }
);
export type ItemOf<K extends Item["kind"]> = Extract<Item, { kind: K }>;

/** A stretch of the line under a conversation's title. */
export type HeadPart = { t: string; href?: string; strong?: true; title?: string };
/** Something a thread waits on the user for. layers: a deploy approval's stack. */
export type Req = { id: string; threadId?: string; threadTitle?: string; kind: "input" | "decision"; question: string; options?: string[]; layers?: Layer[] };
/** A conversation page's changing part: its items, how many older ones were left out, and what the running turn is doing. */
export type Log = { log: Item[]; more: number; busy: boolean; now?: string; draft?: string | true };
