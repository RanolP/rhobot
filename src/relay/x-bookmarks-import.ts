import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { KeptMap, STATE_DB } from "../durable/kept.ts";
import type { GrokBotUsage, Run } from "./grokbot-usage.ts";
import { readAnswer, type XPost } from "./x-search.ts";

/**
 * The local copy of the user's X bookmarks, pulled page by page through the Grok Bot bridge so the full list never passes
 * through an agent's context while it is sorted. A pull puts new ones on top (bookPull; on an empty copy it walks them all);
 * triaged rows stay, marked removed. Each page is one Bot run whose answer comes later, so the walk's place is in the database.
 */
export type BookmarkPage = { posts: XPost[]; next?: string };

const idOf = (url: string) => /status\/(\d+)/.exec(url)?.[1];

/**
 * A row of the copy; removedAt: when it was triaged (queued to come off X), set once it is off, so the copy stays as the record but leaves the inbox.
 * savedAt: when a pull first saw it (absent on rows older than that record).
 */
type Saved = XPost & { id: string; savedAt?: string; removedAt?: string; ko?: string };

/** Stores Korean drafts by id (src/relay/x-bookmarks-translate.ts); "" means the post is already Korean. */
export function setKorean(file: string, ko: Record<string, string>): number {
  const all = readBookmarks(file);
  let set = 0;
  for (const b of all) if (b.id in ko) { b.ko = ko[b.id]!; set++; }
  if (set > 0) writeAtomic(file, all.map((b) => JSON.stringify(b)).join("\n") + "\n");
  return set;
}

export function readBookmarks(file: string): Saved[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Saved);
}

/** Records that these bookmarks are no longer on X (removed through x_bookmark_edit, or earlier by hand); unknown ids come back. */
export function markRemoved(file: string, ids: string[], at: (id: string) => string = () => new Date().toISOString()): { marked: number; unknown: string[] } {
  const all = readBookmarks(file);
  const want = new Set(ids);
  let marked = 0;
  for (const b of all) {
    if (!want.has(b.id)) continue;
    want.delete(b.id);
    if (b.removedAt === undefined) { b.removedAt = at(b.id); marked++; }
  }
  if (marked > 0) writeAtomic(file, all.map((b) => JSON.stringify(b)).join("\n") + "\n");
  return { marked, unknown: [...want] };
}

/**
 * The removal queue: bookmarks triaged but still on X. Every Bot run spends the user's weekly allowance, so an agent
 * only queues them; they leave the inbox at once and the host takes them off X many to a run (removalDue). It lives in the
 * state database next to the copy, not in the copy's rows: an id can be queued before a pull has brought it into the copy.
 */
const queueOf = (file: string) => new KeptMap<{ at: number }>(`bookmark-removals:${basename(file)}`, { file: join(dirname(file), STATE_DB), max: 100_000 });
export function removalQueue(file: string): string[] {
  return queueOf(file).entries().map(([id]) => id);
}

/** Queues ids in the order given, after those already waiting; ids already off X or already queued are not queued again. */
export function queueRemoval(file: string, ids: string[], now: number = Date.now()): { queued: number; waiting: number } {
  const bad = ids.find((id) => !/^\d+$/.test(id));
  if (bad !== undefined) throw new Error(`not a tweet id: ${bad}; nothing was queued`);
  const queue = queueOf(file);
  const before = queue.size;
  const skip = new Set([...removalQueue(file), ...readBookmarks(file).filter((b) => b.removedAt !== undefined).map((b) => b.id)]);
  for (const id of new Set(ids)) if (!skip.has(id)) queue.set(id, { at: now });
  const waiting = queue.size;
  return { queued: waiting - before, waiting };
}

export function unqueueRemoval(file: string, ids: string[]): void {
  const queue = queueOf(file);
  for (const id of ids) queue.delete(id);
}

/** Ids to one Bot run. */
const REMOVE_BATCH = 25;
/** The queue goes out once nothing was added for this long, so a triage session's removals leave together; a full batch need not wait. */
const REMOVE_QUIET_MS = 10 * 60_000;
/** At most one removal run in this time: nobody waits for them, and each spends the user's allowance. */
const REMOVE_GAP_MS = 30 * 60_000;

/** The ids the next removal run should take, empty while none is due. All it looks at is in the database, so a restart changes nothing. */
export function removalDue(file: string, usage: GrokBotUsage, now: number = Date.now()): string[] {
  const rows = queueOf(file).entries();
  if (rows.length === 0 || usage.inFlight("remove") || now - usage.lastAt("remove") < REMOVE_GAP_MS || usage.blocked() !== undefined) return [];
  const newest = rows.reduce((at, [, row]) => Math.max(at, row.at), 0);
  if (rows.length < REMOVE_BATCH && now - newest < REMOVE_QUIET_MS) return [];
  return rows.slice(0, REMOVE_BATCH).map(([id]) => id);
}

/**
 * The ids a remove's result says are off X. A Bot with an earlier skill does not name the id in a step: when every step is
 * nameless and off, one step per id means all of them, and a lone step means the first (all that skill took off). Any other
 * nameless step is left out, as which id it was for is unknown; removing that id again later does no harm.
 */
function removedIds(result: unknown, ids: string[]): string[] {
  const steps = ((result ?? {}) as { steps?: { tweet_id?: unknown }[] }).steps ?? [];
  const done = steps.filter((s) => /"bookmarked"\s*:\s*false/.test(JSON.stringify(s)));
  if (done.length > 0 && done.length === steps.length && done.every((s) => s.tweet_id === undefined)) {
    return steps.length === ids.length ? [...ids] : steps.length === 1 ? ids.slice(0, 1) : [];
  }
  const off = done.filter((s) => s.tweet_id !== undefined).map((s) => String(s.tweet_id));
  return ids.filter((id) => off.includes(id));
}

/**
 * Books the answer to a removal run that asked for ids (undefined: none came). Those the Bot did not take off go to the back,
 * so a dead id does not hold up the rest; error: why none came off.
 */
export function settleRemoval(file: string, ids: string[], result: unknown): { removed: string[]; error?: string } {
  const removed = removedIds(result, ids);
  const queue = queueOf(file);
  // Dated by when it was triaged, not by when the Bot got to it: the day it counts for (bookmarkFlow) must not move.
  if (removed.length > 0) markRemoved(file, removed, (id) => new Date(queue.get(id)?.at ?? Date.now()).toISOString());
  for (const id of ids) {
    const row = queue.get(id);
    if (row === undefined) continue; // withdrawn meanwhile
    queue.delete(id);
    if (!removed.includes(id)) queue.set(id, row);
  }
  return { removed, ...(removed.length > 0 ? {} : { error: result === undefined ? "Grok Bot did not answer" : JSON.stringify(result).slice(0, 300) }) };
}

/**
 * A bookmark search query as a predicate over a row's searchable text (case-insensitive substrings). Words in a group must
 * all appear (AND); groups split by `|` or a bare `OR` are alternatives, so `subtyping | OOP | "type theory"` finds a row
 * holding any of them. Double quotes keep a phrase as one word. An empty query matches everything.
 */
export function bookmarkQuery(query: string | undefined): (haystack: string) => boolean {
  const groups: string[][] = [[]];
  for (const m of (query ?? "").matchAll(/"([^"]*)"|(\|)|(\S+)/g)) {
    if (m[2] !== undefined || m[3] === "OR") { if (groups.at(-1)!.length > 0) groups.push([]); continue; }
    const word = (m[1] ?? m[3] ?? "").toLowerCase().trim();
    if (word) groups.at(-1)!.push(word);
  }
  const alts = groups.filter((g) => g.length > 0);
  if (alts.length === 0) return () => true;
  return (haystack) => { const h = haystack.toLowerCase(); return alts.some((g) => g.every((w) => h.includes(w))); };
}

/**
 * The untriaged bookmarks (on X and not queued for removal), a page at a time: what the bookmark inbox lists.
 * query keeps rows whose id, author, name or text match it (bookmarkQuery: words AND, `|` or OR between alternatives). sort: saved (the copy's order, latest bookmarked
 * first; the default), new / old (by the post's date, undated last), author (by handle, then the copy's order).
 */
export type InboxSort = "saved" | "new" | "old" | "author";
export function inboxBookmarks(file: string, options: { offset?: number; limit?: number; query?: string; sort?: InboxSort }): { left: number; matched: number; rows: { id: string; url: string; author?: string; name?: string; date?: string; text: string; ko?: string }[] } {
  const queued = new Set(removalQueue(file));
  const open = readBookmarks(file).filter((b) => b.removedAt === undefined && !queued.has(b.id));
  const match = bookmarkQuery(options.query);
  const hits = open.filter((b) => match(`${b.id} ${b.author ?? ""} ${b.name ?? ""} ${b.text ?? ""} ${b.ko ?? ""}`));
  const time = (d?: string): number => { const t = d ? Date.parse(d) : NaN; return Number.isNaN(t) ? NaN : t; };
  if (options.sort === "new" || options.sort === "old") {
    const sign = options.sort === "new" ? -1 : 1;
    hits.sort((a, b) => { const x = time(a.date), y = time(b.date); return Number.isNaN(x) ? (Number.isNaN(y) ? 0 : 1) : Number.isNaN(y) ? -1 : sign * (x - y); });
  } else if (options.sort === "author") hits.sort((a, b) => (a.author ?? "").toLowerCase().localeCompare((b.author ?? "").toLowerCase()));
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.max(1, Math.min(100, options.limit ?? 50));
  const rows = hits.slice(offset, offset + limit).map((b) => ({ id: b.id, url: b.url, author: b.author, name: b.name, date: b.date, text: (b.text ?? "").slice(0, 600), ...(b.ko ? { ko: b.ko.slice(0, 800) } : {}) }));
  return { left: open.length, matched: hits.length, rows };
}

/**
 * Compact rows of the imported copy for an agent to read in slices. `chars` below 280 is the skim mode for reading the whole
 * copy in one context (grouping): rows drop url and date (the url is x.com/<author>/status/<id>) and the text is
 * whitespace-collapsed and cut to that many characters, so 1,000+ rows fit where full rows overflow the tool result.
 */
export function localBookmarks(file: string, options: { offset?: number; limit?: number; query?: string; chars?: number }): { total: number; matched: number; rows: { i: number; id: string; url?: string; author?: string; date?: string; text: string; removed?: true }[] } {
  const all = readBookmarks(file);
  const match = bookmarkQuery(options.query);
  const hits = all.map((b, i) => ({ b, i })).filter(({ b }) => match(`${b.id} ${b.author ?? ""} ${b.name ?? ""} ${b.text ?? ""}`));
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.max(1, Math.min(200, options.limit ?? 50));
  const chars = Math.max(20, Math.min(280, options.chars ?? 280));
  const skim = chars < 280;
  const rows = hits.slice(offset, offset + limit).map(({ b, i }) => {
    const text = skim ? (b.text ?? "").replace(/\s+/g, " ").trim().slice(0, chars) : (b.text ?? "").slice(0, 280);
    const removed = b.removedAt === undefined ? {} : { removed: true as const };
    return skim ? { i, id: b.id, author: b.author, text, ...removed } : { i, id: b.id, url: b.url, author: b.author, date: b.date, text, ...removed };
  });
  return { total: all.length, matched: hits.length, rows };
}

function writeAtomic(file: string, text: string): void {
  writeFileSync(`${file}.tmp`, text);
  renameSync(`${file}.tmp`, file);
}

/**
 * Bookmarks in and out per KST day, newest day first; left: still untriaged (what the inbox lists), waiting: triaged and
 * queued to come off X. removed counts what was triaged that day, off X already or still waiting. added counts rows a pull of new ones saw first that day; addedSince: the first day with such a
 * pull, absent before any (0 added on an earlier day means not measured, not none).
 */
export type BookmarkFlow = { left: number; waiting: number; addedSince?: string; days: { day: string; added: number; removed: number }[] };
export function bookmarkFlow(file: string, days = 7, now: number = Date.now()): BookmarkFlow {
  const dayOf = (ms: number) => new Date(ms + 9 * 3_600_000).toISOString().slice(0, 10);
  const added = new Map<string, number>();
  const removed = new Map<string, number>();
  const count = (into: Map<string, number>, at: string | undefined) => {
    if (at === undefined) return;
    const day = dayOf(Date.parse(at));
    into.set(day, (into.get(day) ?? 0) + 1);
  };
  const queued = new Map(queueOf(file).entries());
  for (const b of readBookmarks(file)) {
    count(added, b.savedAt);
    count(removed, b.removedAt);
    if (b.removedAt !== undefined) queued.delete(b.id);
  }
  for (const row of queued.values()) count(removed, new Date(row.at).toISOString());
  const addedSince = [...added.keys()].sort()[0];
  return {
    left: inboxBookmarks(file, {}).left,
    waiting: removalQueue(file).length,
    ...(addedSince === undefined ? {} : { addedSince }),
    days: Array.from({ length: days }, (_, n) => dayOf(now - n * 86_400_000)).map((day) => ({ day, added: added.get(day) ?? 0, removed: removed.get(day) ?? 0 })),
  };
}

/** Moves when the inbox or its graph would look different; cheap enough to ask every few seconds (the copy is not read). */
export function bookmarkStamp(file: string): unknown[] {
  return [existsSync(file) ? statSync(file).mtimeMs : 0, removalQueue(file)];
}

/**
 * A pull walks from the newest bookmark until a page holds one the copy already had. A walk cut short (pages, a Bot failure)
 * leaves its token and place here, and the next pull finishes it before looking at the top again: starting over would meet the
 * rows just added and leave a hole below them.
 */
const walkOf = (file: string) => new KeptMap<{ next?: string; placed: number }>(`bookmark-walk:${basename(file)}`, { file: join(dirname(file), STATE_DB), max: 1 });

/** Puts one page's new bookmarks in their place; next: the token of the page to ask for now (absent: caught up). undefined: the walk has moved on since this page was asked for. */
function placeNewPage(file: string, asked: string | undefined, page: BookmarkPage, now: number): { added: number; next?: string } | undefined {
  const walk = walkOf(file).get("walk") ?? { placed: 0 };
  if (walk.next !== asked) return undefined;
  const all = readBookmarks(file);
  const have = new Set(all.map((b) => b.id));
  // Only rows still on X mark the end: one taken off and bookmarked again would end the walk early.
  const before = new Set(all.slice(walk.placed).filter((b) => b.removedAt === undefined).map((b) => b.id));
  const ids = page.posts.map((post) => idOf(post.url));
  const savedAt = new Date(now).toISOString();
  const fresh: Saved[] = [];
  page.posts.forEach((post, n) => {
    const id = ids[n];
    if (id === undefined || have.has(id)) return;
    have.add(id);
    fresh.push({ ...post, id, savedAt });
  });
  if (fresh.length > 0) writeAtomic(file, [...all.slice(0, walk.placed), ...fresh, ...all.slice(walk.placed)].map((b) => JSON.stringify(b)).join("\n") + "\n");
  const next = ids.some((id) => id !== undefined && before.has(id)) ? undefined : page.next || undefined;
  walkOf(file).set("walk", next === undefined ? { placed: 0 } : { next, placed: walk.placed + fresh.length });
  return { added: fresh.length, ...(next === undefined ? {} : { next }) };
}

export type PullDone = { added: number; pages: number; caughtUp: boolean; stopped?: string };

/** Starts a pull of up to `pages` pages where the last one stopped; resolves once the first request is out. */
export async function startPull(file: string, threadId: string, pages: number, request: (run: Pick<Run, "threadId" | "pull">) => Promise<void>): Promise<void> {
  const next = walkOf(file).get("walk")?.next;
  await request({ threadId, pull: { ...(next === undefined ? {} : { next }), left: pages, pages: 0, added: 0 } });
}

/** Books one page's answer (undefined: none came) and asks for the next. Returns the pull's outcome once it ended, undefined while it goes on. */
export async function bookPull(file: string, run: Run, result: unknown, request: (run: Pick<Run, "threadId" | "pull">) => Promise<void>, now: number = Date.now()): Promise<PullDone | undefined> {
  const pull = run.pull!;
  let { added, pages } = pull;
  try {
    const placed = placeNewPage(file, pull.next, readAnswer({ kind: "read" }, result) as BookmarkPage, now);
    if (placed === undefined) return undefined;
    added += placed.added;
    pages++;
    if (placed.next === undefined || pull.left <= 1) return { added, pages, caughtUp: placed.next === undefined };
    await request({ ...(run.threadId === undefined ? {} : { threadId: run.threadId }), pull: { next: placed.next, left: pull.left - 1, pages, added } });
    return undefined;
  } catch (error) {
    return { added, pages, caughtUp: false, stopped: error instanceof Error ? error.message : String(error) };
  }
}
