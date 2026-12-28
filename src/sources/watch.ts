import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { XMLParser } from "fast-xml-parser";
import { keepNothing, type Keep, type KeptMap } from "../durable/kept.ts";
import type { EventInput } from "../orchestrator/event.ts";
import type { Rule } from "../orchestrator/pipeline.ts";
import { decodeBody } from "../web/charset.ts";
import { assertPublicUrl, followPublic } from "../web/public-url.ts";
import { stripInvisible } from "./invisible.ts";
import type { SourceStatus } from "./status.ts";

const bodyText = async (response: Response): Promise<string> => decodeBody(await response.arrayBuffer(), response.headers.get("content-type") ?? "");

export type WatchSource = { url: string; kind: "page" | "rss"; everyMin: number };
/** A subscription the agent added (watch_add), kept in the data dir apart from settings.json. */
/** title: what the source is, in a few words; group: a short shared category. Both only label it in the panel's list. */
export type Subscription = WatchSource & { note?: string; title?: string; group?: string; addedAt: string };
export type SubscriptionLabel = { title?: string; group?: string };
export const WATCH_SOURCE = "Watch";

const CAFE_LIST = "https://apis.naver.com/cafe-web/";

/**
 * Official rule: rss.item events of every feed are held for windowMs since the first, then arrive as one batch: feeds are polled hourly, so a shorter
 * window wakes the news thread every hour for an item or two. A Naver Cafe board is watched to act on a post, not to read news: it waits only two minutes.
 */
export function rssDebounce(windowMs = 3 * 3_600_000): Rule {
  return {
    name: "rss-debounce",
    evaluate: (event) => {
      if (event.type !== "rss.item") return "pass";
      const url = (event.payload as { url?: unknown } | null)?.url;
      if (typeof url === "string" && url.startsWith(CAFE_LIST)) return { key: `rss:${url}`, quietMs: 120_000, maxWaitMs: 600_000 };
      return { key: "rss", quietMs: windowMs, maxWaitMs: windowMs };
    },
  };
}
const EXCERPT = 2000;
/** Failed polls in a row before a watch reports itself broken. */
const FAIL_STREAK = 3;
const KEEP_TEXT = 200_000;
const KEEP_SEEN = 1000;

/** Last-seen state per url, in the durable state dir so a restart does not re-emit. A page keeps its text for the line diff; a feed keeps item ids. */
type State = { [url: string]: { hash: string; text: string; v?: number } | { seen: string[] } };
/** Raised when htmlToText changes what it keeps: a text saved by an older version is replaced quietly, not reported as a page change. */
const TEXT_VERSION = 3;

/** One tag, a ">" inside a quoted attribute value included (JSON in data-props, a class like "[&>svg]"). */
const TAG = /<\/?([a-z][a-z0-9-]*)(?:[^>=]|=\s*"[^"]*"|=\s*'[^']*'|=(?!\s*["']))*>/gi;
const BLOCK = /^(p|div|br|li|ul|ol|tr|td|th|table|h[1-6]|section|article|header|footer|nav|blockquote|pre|hr)$/i;

const ENTITIES: { [name: string]: string } = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/**
 * HTML to lines of text: scripts, styles and comments go, block tags break lines, entities decode, blank lines vanish.
 * <noscript> content stays: the watcher fetches without JavaScript, and a JS-rendered page often puts its real list
 * (events, posts) there for such clients, so dropping it leaves only the page chrome to diff.
 * MathML <annotation> goes: browsers never show it, and its generated wording can change while the formula does not.
 */
export function htmlToText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|template|annotation|annotation-xml)(?=[\s>])[\s\S]*?<\/\1>/gi, "")
    .replace(TAG, (_, name: string) => (BLOCK.test(name) ? "\n" : ""))
    .replace(/<[^>]+>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body: string) => {
      if (body.startsWith("#")) {
        const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : Number(body.slice(1));
        return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : whole;
      }
      return ENTITIES[body.toLowerCase()] ?? whole;
    })
    .split("\n")
    .map((line) => stripInvisible(line).replace(/\s+/g, " ").trim())
    .filter((line) => line !== "")
    .join("\n");
}

/** Lines present in one text and not in the other beyond counters (compared by shape), joined and cut to EXCERPT chars. */
function onlyIn(text: string, other: string): string {
  const known = new Set(other.split("\n").map(shape));
  return text.split("\n").filter((line) => !known.has(shape(line))).join("\n").slice(0, EXCERPT);
}

/** The text cut to KEEP_TEXT at a line end, so a half line at the cut never reads as a changed line. */
function keepLines(text: string): string {
  if (text.length <= KEEP_TEXT) return text;
  const cut = text.slice(0, KEEP_TEXT);
  const end = cut.lastIndexOf("\n");
  return end > 0 ? cut.slice(0, end) : cut;
}

/**
 * A counter line masked: a bare number ("6.8K", "35m", "15h"; votes, views, relative times tick on their own) or a number
 * with one label word after it ("476 Followers", "2,430 posts"), or the lone "-" a counter shows at zero. A number inside
 * text ("price 10") stays. A relative time that is the whole line or a whole "·"-separated part of it ("Today·Name") is
 * masked in place, so the rest of the line still counts; one inside a sentence stays. An activity label before it
 * ("updated a model 35 minutes ago") is kept, and bare counters right after it ("Updated 3 days ago • 235 • 4") are dropped.
 */
const shape = (line: string): string =>
  line === "-" || (/^[\d,.:+\-%kKmMbBhsdwy ]+$/.test(line) && /\d/.test(line)) || /^\d[\d,.]*\s*[kKmMbB]?\s+[A-Za-z]+$/.test(line) ? "#" : line.replace(RELATIVE_TIME, "$1$2#");

const RELATIVE_TIME =
  /(^|[·•|]\s*)((?:(?:updated|published|posted|created|edited)(?: an? [a-z]+)? )?)(?:just now|today|yesterday|(?:(?:about|over|almost|less than) )?(?:\d+|an?) (?:second|minute|hour|day|week|month|year)s? ago)(?=\s*(?:$|[·•|]))(?:\s*[·•|]\s*\d[\d.,]*[kKmMbB]?(?=\s*(?:$|[·•|])))*/gi;

/** Whether two page texts differ beyond reordered lines and bare counters (a line set compared by shape). */
export function meaningfulChange(before: string, after: string): boolean {
  const left = new Set(before.split("\n").map(shape));
  const right = new Set(after.split("\n").map(shape));
  if (left.size !== right.size) return true;
  for (const line of left) if (!right.has(line)) return true;
  return false;
}

const BARE_DATE = /^(?:[A-Za-z]{3,9}\.? \d{1,2},? \d{4}|\d{1,2} [A-Za-z]{3,9}\.? \d{4})$/;

/**
 * Whether the whole change is one bare date line turning into today's date (today anywhere on Earth): the page prints
 * its own clock. A date that moves to another day (a deadline, a release date) is a change.
 */
export function clockTick(gone: string, added: string, now: number): boolean {
  if (!BARE_DATE.test(gone) || !BARE_DATE.test(added)) return false;
  const day = new Date(added);
  const shown = Date.UTC(day.getFullYear(), day.getMonth(), day.getDate());
  return [-12, 0, 14].some((hours) => Math.floor((now + hours * 3_600_000) / 86_400_000) * 86_400_000 === shown);
}

const text = (value: unknown): string => {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number") return String(value);
  if (typeof value === "object" && value !== null && "#text" in value) return text((value as { "#text": unknown })["#text"]);
  return "";
};
const list = (value: unknown): unknown[] => (value === undefined ? [] : Array.isArray(value) ? value : [value]);

/**
 * The seen ids to keep after a poll. Every id the feed lists now is always kept, so a feed with more items
 * than KEEP_SEEN cannot push its own items out and have them re-emitted next poll; older ids that left the
 * feed fill the rest up to KEEP_SEEN.
 */
export function nextSeen(seen: readonly string[], items: readonly FeedItem[]): string[] {
  const current = [...new Set(items.map((i) => i.id))];
  const inFeed = new Set(current);
  const gone = seen.filter((id) => !inFeed.has(id));
  const room = Math.max(0, KEEP_SEEN - current.length);
  return [...(room === 0 ? [] : gone.slice(-room)), ...current];
}

export type FeedItem ={ id: string; title: string; link: string; published?: string };

/**
 * A Naver Cafe board's article list (cafe2/ArticleListV2dot1.json), the only feed a cafe has: its counters (reads,
 * comments) move on every poll, so it is read as items by article id, not as a page. An answer without the list
 * (an error, a closed board) throws, so the watch reports itself failed instead of falling silent.
 */
function parseCafeList(json: string): FeedItem[] {
  const result = (JSON.parse(json) as { message?: { result?: { cafeId?: number; articleList?: { articleId: number; subject: string; writeDateTimestamp: number }[] } } }).message?.result;
  if (result?.cafeId === undefined || !Array.isArray(result.articleList)) throw new Error("not a Naver Cafe article list");
  return result.articleList.map((a) => ({
    id: String(a.articleId),
    title: a.subject,
    link: `https://cafe.naver.com/ca-fe/cafes/${result.cafeId}/articles/${a.articleId}`,
    published: new Date(a.writeDateTimestamp).toISOString(),
  }));
}

/** RSS 2.0 (rss.channel.item), Atom (feed.entry) and a Naver Cafe article list; throws when the document is none of them. */
export function parseFeed(xml: string): FeedItem[] {
  if (xml.trimStart().startsWith("{")) return parseCafeList(xml);
  const doc = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_" }).parse(xml) as { rss?: { channel?: { item?: unknown } }; feed?: { entry?: unknown } };
  const rows = doc.rss ? list(doc.rss.channel?.item) : doc.feed ? list(doc.feed.entry) : undefined;
  if (!rows) throw new Error("not an RSS or Atom document");
  return rows.map((row) => {
    const r = row as Record<string, unknown>;
    const links = list(r["link"]);
    const alternate = links.find((l) => typeof l === "object" && l !== null && ((l as Record<string, unknown>)["@_rel"] ?? "alternate") === "alternate") ?? links[0];
    const link = typeof alternate === "object" && alternate !== null ? text((alternate as Record<string, unknown>)["@_href"]) : text(alternate);
    const title = text(r["title"]);
    const published = text(r["pubDate"]) || text(r["published"]) || text(r["updated"]);
    return { id: text(r["guid"]) || text(r["id"]) || link || title, title, link, ...(published === "" ? {} : { published }) };
  });
}

/**
 * The feed an HTML page advertises (<link rel="alternate" type="application/atom+xml|rss+xml" href>), resolved against
 * the page url. A sub-page (a site's /changelog/) often advertises the whole site's feed next to its own, so the feed
 * whose path shares the longest leading run of segments with the page wins (same host first). Among equals Atom wins
 * over RSS (the user's preference: Atom is the well-specified format), then the first advertised.
 */
export function discoverFeed(html: string, base: string): string | undefined {
  const segments = (u: URL) => u.pathname.split("/").filter((s) => s !== "");
  let page: URL | undefined;
  try {
    page = new URL(base);
  } catch {
    page = undefined;
  }
  const pageSegs = page === undefined ? [] : segments(page);
  const score = (url: string, atom: boolean): number => {
    const u = new URL(url);
    let shared = 0;
    const feedSegs = segments(u);
    while (shared < pageSegs.length && shared < feedSegs.length && pageSegs[shared] === feedSegs[shared]) shared++;
    const sameHost = page !== undefined && u.host === page.host ? 1 : 0;
    return shared * 4 + sameHost * 2 + (atom ? 1 : 0);
  };
  let best: { url: string; score: number } | undefined;
  for (const tag of html.match(/<link\b[^>]*>/gi) ?? []) {
    const attr = (name: string) => new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, "i").exec(tag)?.[1];
    const type = attr("type") ?? "";
    if (!/alternate/i.test(attr("rel") ?? "") || !/(rss|atom)\+xml/i.test(type)) continue;
    const href = attr("href");
    if (href === undefined || href === "") continue;
    let url: string;
    try {
      url = new URL(href.replaceAll("&amp;", "&"), base).toString();
    } catch {
      continue;
    }
    const s = score(url, /atom\+xml/i.test(type));
    if (best === undefined || s > best.score) best = { url, score: s };
  }
  return best?.url;
}

/**
 * Event source: polls each configured url every everyMin minutes (the first poll right at start).
 * page: strips the HTML to text and hashes it; a changed hash emits watch.changed { url, before?, after } (excerpts of the changed lines).
 * rss: emits rss.item { url, title, link, published?, note? } per item not seen before. A url's first successful poll only records the baseline.
 * A failed fetch is logged and leaves the state as it was; the next interval tries again. State is saved after emitting, so a crash in between repeats an event rather than losing it.
 */
export class Watch {
  readonly #file: string;
  readonly #emit: (input: EventInput) => void;
  readonly #log: (message: string) => void;
  readonly #fetch: typeof fetch;
  readonly #checkUrl: (url: string) => Promise<unknown>;
  readonly #timers = new Map<string, ReturnType<typeof setInterval>>();
  readonly #last = new Map<string, { at: string; error?: string }>();
  /** Per failing url: failed polls in a row, when the last one was counted, and whether watch.failed was reported. Gone on success. */
  readonly #failing: KeptMap<{ polls: number; at: number; told: boolean }>;
  #entries: readonly WatchSource[] = [];
  /** settings.json's sources.watch, as last configured; the polled set is it plus the agent's subscriptions. */
  #configured: readonly WatchSource[] = [];
  readonly #subsFile: string | undefined;
  #subs: Subscription[] = [];
  #state: State;
  #stopped = false;

  readonly #itemLog: string | undefined;

  /** checkUrl: refuses an address the agent may not watch, asked on every redirect hop (default: anything not on the public web). */
  constructor(options: { stateFile: string; emit: (input: EventInput) => void; log: (message: string) => void; fetch?: typeof fetch; checkUrl?: (url: string) => Promise<unknown>;subscriptionsFile?: string; itemLogFile?: string; keep?: Keep }) {
    this.#file = options.stateFile;
    this.#failing = (options.keep ?? keepNothing)("watch-failing");
    this.#itemLog = options.itemLogFile;
    this.#emit = options.emit;
    this.#log = options.log;
    this.#fetch = options.fetch ?? fetch;
    this.#checkUrl = options.checkUrl ?? ((url) => assertPublicUrl(url));
    this.#subsFile = options.subscriptionsFile;
    try {
      this.#state = JSON.parse(readFileSync(this.#file, "utf8")) as State;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.#log(`watch state ${this.#file} unreadable, starting from baselines: ${(error as Error).message}`);
      this.#state = {};
    }
    if (this.#subsFile !== undefined) {
      try {
        const raw: unknown = JSON.parse(readFileSync(this.#subsFile, "utf8"));
        if (Array.isArray(raw)) this.#subs = raw.filter((s): s is Subscription => typeof s === "object" && s !== null && typeof s.url === "string" && (s.kind === "page" || s.kind === "rss") && typeof s.everyMin === "number");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.#log(`watch subscriptions ${this.#subsFile} unreadable: ${(error as Error).message}`);
      }
    }
  }

  /** The agent's own subscriptions (watch_add), apart from settings.json. */
  subscriptions(): readonly Subscription[] {
    return this.#subs;
  }

  /** Sets the panel label (title, group) of an agent subscription without re-fetching it; false when there is none of that url. */
  relabel(url: string, label: SubscriptionLabel): boolean {
    const i = this.#subs.findIndex((s) => s.url === url);
    const sub = this.#subs[i];
    if (sub === undefined) return false;
    this.#subs = this.#subs.with(i, { ...sub, ...(label.title === undefined ? {} : { title: label.title }), ...(label.group === undefined ? {} : { group: label.group }) });
    this.#saveSubs();
    return true;
  }

  /** Fetches an address the agent chose: its text goes into the conversation, so it may not reach this Mac or its network. */
  async #fetchChosen(url: string): Promise<Response> {
    return (await followPublic(url, {}, this.#fetch, this.#checkUrl)).res;
  }

  /**
   * Subscribes to a url (replacing an earlier subscription of it). An rss subscription to an HTML page follows the page's
   * feed link (<link rel="alternate" type="application/rss+xml|atom+xml">). Checks the url once before saving: a feed must
   * parse. The first poll only records the baseline, so nothing old is emitted. A page answers with the text the watch
   * sees: a page built by JavaScript answers 200 with an empty shell, and only that text tells it will never change.
   */
  async subscribe(entry: WatchSource & { note?: string } & SubscriptionLabel): Promise<Subscription & { items?: number; sees?: { chars: number; start: string } }> {
    if (this.#subsFile === undefined) throw new Error("subscriptions are not set up here");
    if (!/^https?:\/\//.test(entry.url)) throw new Error("url must be http(s)");
    let url = entry.url;
    let items: number | undefined;
    const response = await this.#fetchChosen(url);
    let body = await bodyText(response);
    if (!response.ok) throw new Error(`${url} answered ${response.status}`);
    if (entry.kind === "rss") {
      try {
        items = parseFeed(body).length;
      } catch {
        const found = discoverFeed(body, url);
        if (found === undefined) throw new Error(`${url} is not an RSS/Atom feed and links to none`);
        url = found;
        const again = await this.#fetchChosen(url);
        body = await bodyText(again);
        if (!again.ok) throw new Error(`feed ${url} answered ${again.status}`);
        items = parseFeed(body).length;
      }
    }
    // A re-subscription keeps the label it had unless it gives a new one.
    const prev = this.#subs.find((s) => s.url === url);
    const title = entry.title ?? prev?.title;
    const group = entry.group ?? prev?.group;
    const saved: Subscription = { url, kind: entry.kind, everyMin: entry.everyMin, ...(entry.note === undefined ? {} : { note: entry.note }), ...(title === undefined ? {} : { title }), ...(group === undefined ? {} : { group }), addedAt: new Date().toISOString() };
    this.#subs = [...this.#subs.filter((s) => s.url !== url), saved];
    this.#saveSubs();
    this.configure(this.#configured);
    if (entry.kind === "page") {
      const seen = htmlToText(body);
      return { ...saved, sees: { chars: seen.length, start: seen.slice(0, 300) } };
    }
    return { ...saved, ...(items === undefined ? {} : { items }) };
  }

  /** Drops the agent's subscription of url; false when there was none (a settings.json entry stays). */
  unsubscribe(url: string): boolean {
    const before = this.#subs.length;
    this.#subs = this.#subs.filter((s) => s.url !== url);
    if (this.#subs.length === before) return false;
    this.#failing.delete(url);
    this.#saveSubs();
    this.configure(this.#configured);
    return true;
  }

  #saveSubs(): void {
    if (this.#subsFile === undefined) return;
    mkdirSync(dirname(this.#subsFile), { recursive: true });
    writeFileSync(`${this.#subsFile}.tmp`, JSON.stringify(this.#subs, null, 2));
    renameSync(`${this.#subsFile}.tmp`, this.#subsFile);
  }

  /** Makes the polled set equal to entries (plus the agent's subscriptions): new ones are polled now and then every everyMin, removed or changed ones stop. */
  configure(configured: readonly WatchSource[]): void {
    this.#configured = configured;
    const entries = [...configured, ...this.#subs.filter((s) => !configured.some((c) => c.url === s.url)).map(({ url, kind, everyMin }) => ({ url, kind, everyMin }))];
    this.#entries = entries;
    const wanted = new Map(entries.map((entry) => [JSON.stringify(entry), entry]));
    for (const [key, timer] of this.#timers) {
      if (wanted.has(key)) continue;
      clearInterval(timer);
      this.#timers.delete(key);
    }
    for (const [key, entry] of wanted) {
      if (this.#timers.has(key)) continue;
      this.#timers.set(key, setInterval(() => void this.poll(entry), entry.everyMin * 60_000).unref());
      void this.poll(entry, true);
    }
  }

  stop(): void {
    this.#stopped = true;
    this.configure([]);
  }

  /** Per polled url: when it was last polled and how that poll ended. */
  status(): SourceStatus[] {
    return this.#entries.map((entry) => {
      const last = this.#last.get(entry.url);
      const sub = this.#subs.find((s) => s.url === entry.url);
      return { source: "Watch", target: entry.url, ...(last ? { lastPollAt: last.at } : {}), ...(last?.error === undefined ? {} : { lastError: last.error }), ...(sub?.title === undefined ? {} : { title: sub.title }), ...(sub?.group === undefined ? {} : { group: sub.group }) };
    });
  }

  /**
   * One poll of one entry; never throws.
   * Like a sensor whose unexpected exit is reported back to its owner (Jido's StartSensor), a watch that keeps failing
   * says so once: FAIL_STREAK failures in a row emit watch.failed { url, error, failures, origin, note? }, and the first success
   * after that emits watch.recovered { url }. A single blip stays in the log and the status only.
   * early: the poll configure makes at once, on every start. Several deploys in a row must not turn one blip into a streak,
   * so its failure counts only when the entry's interval has passed since the last one counted.
   */
  async poll(entry: WatchSource, early = false): Promise<void> {
    const note = (error?: string) => {
      this.#last.set(entry.url, { at: new Date().toISOString(), ...(error === undefined ? {} : { error }) });
      const was = this.#failing.get(entry.url);
      if (error === undefined) {
        this.#failing.delete(entry.url);
        if (was?.told === true) this.#emit({ type: "watch.recovered", payload: { url: entry.url } });
        return;
      }
      if (early && was !== undefined && Date.now() - was.at < entry.everyMin * 60_000) return;
      const streak = (was?.polls ?? 0) + 1;
      const told = was?.told === true;
      if (!told && streak >= FAIL_STREAK) {
        // settings.json entries win over a subscription of the same url (configure) and watch_remove cannot drop them.
        const fromSettings = this.#configured.some((c) => c.url === entry.url);
        const sub = fromSettings ? undefined : this.#subs.find((s) => s.url === entry.url);
        const origin = fromSettings ? "settings" : "subscription";
        this.#emit({ type: "watch.failed", payload: { url: entry.url, error, failures: streak, origin, ...(sub?.note === undefined ? {} : { note: sub.note }) } });
      }
      this.#failing.set(entry.url, { polls: streak, at: Date.now(), told: told || streak >= FAIL_STREAK });
    };
    try {
      // An address the user wrote in settings.json may be a local one.
      const chosen = this.#subs.some((s) => s.url === entry.url) && !this.#configured.some((c) => c.url === entry.url);
      const response = await (chosen ? this.#fetchChosen(entry.url) : this.#fetch(entry.url));
      const body = await bodyText(response);
      if (!response.ok) {
        const message = `fetch failed with status ${response.status}: ${body.slice(0, 200)}`;
        this.#log(`watch ${entry.url}: ${message}`);
        note(message);
        return;
      }
      if (this.#stopped) return;
      if (entry.kind === "page") this.#page(entry.url, body);
      else this.#rss(entry.url, body);
      note();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#log(`watch ${entry.url}: ${message}`);
      note(message);
    }
  }

  #page(url: string, html: string): void {
    const after = htmlToText(html);
    const hash = createHash("sha256").update(after).digest("hex");
    const previous = this.#state[url];
    const before = previous && "hash" in previous && previous.v === TEXT_VERSION ? previous : undefined;
    const kept = keepLines(after);
    // Only numbers or line order moved (vote counters, trending order): save quietly, no event.
    if (before && before.hash !== hash && meaningfulChange(keepLines(before.text), kept)) {
      const gone = onlyIn(before.text, kept);
      const added = onlyIn(kept, before.text);
      // The same excerpt on both sides (a cut line, a duplicate shuffled) is no change to report.
      if (gone !== added && !clockTick(gone, added, Date.now())) {
        // The subscription's note says what the user wanted from this watch, so the thread can judge the change against it.
        const why = this.#subs.find((s) => s.url === url)?.note;
        this.#emit({ type: "watch.changed", payload: { url, ...(gone === "" ? {} : { before: gone }), after: added, ...(why === undefined ? {} : { note: why }) } });
      }
    }
    if (!before || before.hash !== hash) this.#save(url, { hash, text: kept, v: TEXT_VERSION });
  }

  #rss(url: string, xml: string): void {
    const items = parseFeed(xml);
    const previous = this.#state[url];
    const seen = previous && "seen" in previous ? previous.seen : undefined;
    const known = new Set(seen);
    const fresh = seen ? items.filter((item) => !known.has(item.id)) : [];
    const why = this.#subs.find((s) => s.url === url)?.note;
    // Feeds list the newest first; events go oldest first.
    for (const item of fresh.reverse()) {
      const payload = { url, title: item.title, link: item.link, ...(item.published === undefined ? {} : { published: item.published }) };
      // As in #page: a feed may be watched for one awaited thing (a release, open weights), which only the note tells.
      this.#emit({ type: "rss.item", payload: { ...payload, ...(why === undefined ? {} : { note: why }) } });
      this.#logItem(payload);
    }
    if (!seen || fresh.length > 0) this.#save(url, { seen: nextSeen(seen ?? [], items) });
  }

  /** Every emitted feed item, one JSON line each, kept whole: the conversation archive clips batches, and this is the item list a relevance filter learns from. */
  #logItem(payload: { url: string; title: string; link: string; published?: string }): void {
    if (this.#itemLog === undefined) return;
    try {
      mkdirSync(dirname(this.#itemLog), { recursive: true });
      appendFileSync(this.#itemLog, `${JSON.stringify({ at: new Date().toISOString(), ...payload })}\n`);
    } catch (error) {
      this.#log(`watch item log ${this.#itemLog}: ${(error as Error).message}`);
    }
  }

  #save(url: string, entry: State[string]): void {
    this.#state[url] = entry;
    mkdirSync(dirname(this.#file), { recursive: true });
    writeFileSync(`${this.#file}.tmp`, JSON.stringify(this.#state));
    renameSync(`${this.#file}.tmp`, this.#file);
  }
}
