// What a link in a chat is shown as: a page's title, a tweet's author and words.
import { readFileSync, renameSync, writeFileSync } from "node:fs";

const linkTitles = new Map<string, Promise<LinkPreview | undefined>>();
const PRIVATE_HOST = /^(localhost|.*\.localhost|.*\.local|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.|\[)/i;
const unescapeHtml = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)));

/**
 * The page title of a public http(s) link (og:title, else <title>), for showing a chat link by its title instead of the
 * raw URL. Private and loopback hosts are never fetched; a failure or an untitled page gives undefined. Cached per URL.
 */
export function linkTitle(raw: string, store?: LinkPreviewStore): Promise<LinkPreview | undefined> {
  let url: URL;
  try { url = new URL(raw); } catch { return Promise.resolve(undefined); }
  if (!/^https?:$/.test(url.protocol) || PRIVATE_HOST.test(url.hostname)) return Promise.resolve(undefined);
  const hit = linkTitles.get(url.href);
  if (hit) return hit;
  const kept = store?.get(url.href);
  if (kept) return Promise.resolve(kept);
  const job: Promise<LinkPreview | undefined> = (isTweet(url) ? tweetPreview(url, store?.translate) : pageTitle(url).then((title) => (title === undefined ? undefined : { title })))
    .then((p: LinkPreview | undefined) => {
      // Only a translated (or already Korean) tweet is kept on disk, so one whose translation failed is tried again next time.
      if (p !== undefined && (p.author === undefined || p.ko !== undefined)) store?.set(url.href, p);
      return p;
    })
    .catch(() => undefined);
  if (linkTitles.size > 2000) linkTitles.clear();
  linkTitles.set(url.href, job);
  return job;
}

/**
 * How a chat link is shown: a page by its title; a tweet like a quoted chat line, its author then its words.
 * ko: the tweet's words in Korean ("" when they already are Korean).
 */
export type LinkPreview = { title: string; author?: string; ko?: string };

/** Previews kept across restarts (a tweet's translation costs a model call), and the translator for tweets. */
export type LinkPreviewStore = { get: (url: string) => LinkPreview | undefined; set: (url: string, preview: LinkPreview) => void; translate?: (text: string) => Promise<string | undefined> };
// translate: Korean for the words, "" when they already are Korean, undefined on failure.

/** A JSON file of previews by URL, written whole through tmp+rename; the newest 5000 are kept. */
export function fileLinkPreviewStore(file: string, translate?: (text: string) => Promise<string | undefined>): LinkPreviewStore {
  let cache: Map<string, LinkPreview> | undefined;
  const load = () => {
    if (cache) return cache;
    try { cache = new Map(Object.entries(JSON.parse(readFileSync(file, "utf8")) as Record<string, LinkPreview>)); } catch { cache = new Map(); }
    return cache;
  };
  return {
    get: (url) => load().get(url),
    set: (url, preview) => {
      const c = load();
      c.delete(url);
      c.set(url, preview);
      while (c.size > 5000) c.delete(c.keys().next().value as string);
      try {
        const tmp = `${file}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify(Object.fromEntries(c)));
        renameSync(tmp, file);
      } catch { /* the in-memory copy still serves this run */ }
    },
    ...(translate === undefined ? {} : { translate }),
  };
}
const isTweet = (url: URL) => /^(mobile\.)?(x|twitter)\.com$/i.test(url.hostname.replace(/^www\./, "")) && /^\/[^/]+\/status\/\d+/.test(url.pathname);
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * A tweet's author and words from X's public embed syndication (x.com pages give crawlers no text, and oEmbed is paid).
 * The token is the one X's own embed script derives from the id.
 */
async function tweetPreview(url: URL, translate?: (text: string) => Promise<string | undefined>): Promise<LinkPreview | undefined> {
  const id = /\/status\/(\d+)/.exec(url.pathname)?.[1];
  if (id === undefined) return undefined;
  const token = ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, "");
  const res = await fetch(`https://cdn.syndication.twimg.com/tweet-result?id=${id}&token=${token}`, { signal: AbortSignal.timeout(6000) });
  if (!res.ok) return undefined;
  const o = (await res.json()) as { text?: string; display_text_range?: [number, number]; user?: { screen_name?: string } };
  if (typeof o.text !== "string" || o.user?.screen_name === undefined) return undefined;
  const shown = o.display_text_range === undefined ? o.text : [...o.text].slice(o.display_text_range[0], o.display_text_range[1]).join("");
  const text = unescapeHtml(shown).replace(/\s*https:\/\/t\.co\/\S+/g, "").replace(/\s+/g, " ").trim();
  const preview: LinkPreview = { title: clip(text === "" ? "(미디어)" : text, 160), author: `@${o.user.screen_name}` };
  if (text === "") return { ...preview, ko: "" };
  // The translator answers "" for words already in Korean, undefined when it failed.
  const ko = await translate?.(text).catch(() => undefined);
  return ko === undefined ? preview : { ...preview, ko: clip(ko.replace(/\s+/g, " ").trim(), 160) };
}

async function pageTitle(url: URL): Promise<string | undefined> {
  {
    const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(6000), headers: { "user-agent": "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)", accept: "text/html" } });
    if (!res.ok || !(res.headers.get("content-type") ?? "").includes("html") || res.body === null) return undefined;
    let html = "";
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    while (html.length < 300_000) {
      const { done, value } = await reader.read();
      if (done) break;
      html += decoder.decode(value, { stream: true });
      if (/<\/head>/i.test(html)) break;
    }
    await reader.cancel().catch(() => {});
    const meta = /<meta[^>]+(?:property|name)=["']og:title["'][^>]*>/i.exec(html)?.[0];
    const og = meta === undefined ? undefined : /content=["']([^"']*)["']/i.exec(meta)?.[1];
    const title = (og ?? /<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1] ?? "").replace(/\s+/g, " ").trim();
    if (title === "") return undefined;
    const text = unescapeHtml(title);
    return clip(text, 90);
  }
}
