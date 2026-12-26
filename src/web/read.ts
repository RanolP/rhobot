/**
 * web_read: one way to read whatever a url (or a paper's id) names. It tells the kind apart (page, PDF, paper, video,
 * image, raw text) and, when a page does not give its text, goes on to the next reader by itself: a plain fetch, the same
 * fetch under rhobot's own name, a browser, a paper's open-access copy, and last a search service's excerpts, which the
 * result names as excerpts. The main text is taken out locally, without an LLM, by defuddle (MIT, github.com/kepano/defuddle).
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { decodeBody } from "./charset.ts";
import type { Rendered } from "./render.ts";

const TIMEOUT_MS = 15_000;
const MAX_BYTES = 5 * 1024 * 1024;
/** A PDF or a video. */
const LARGE_TIMEOUT_MS = 60_000;
const MAX_LARGE_BYTES = 50_000_000;
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
/** Some sites refuse a browser's name that does not act like one, and let a reader that says what it is through. */
const OWN_UA = "rhobot/1.0 (personal assistant; web_read)";
const ACCEPT = "text/markdown, text/html;q=0.9, application/xhtml+xml;q=0.8, application/json;q=0.5, */*;q=0.1";

const MAX_REDIRECTS = 5;

export class WebReadError extends Error {
  override name = "WebReadError";
  /** final: no other reader may or could do better (a private address, a missing page). refused: the site turned this client away. */
  readonly final: boolean;
  readonly refused: boolean;
  readonly status: number | undefined;
  constructor(message: string, about: { final?: boolean; refused?: boolean; status?: number } = {}) {
    super(message);
    this.final = about.final === true;
    this.refused = about.refused === true;
    this.status = about.status;
  }
}

/** Loopback, private, link-local, CGNAT or unspecified: an address on this Mac or its network, not the public web. */
export function privateAddress(ip: string): boolean {
  const v = ip.toLowerCase().replace(/^\[|\]$/g, "");
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v);
  if (mapped) return privateAddress(mapped[1]!);
  // The same mapping as a URL writes it (::ffff:7f00:1).
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(v);
  if (hex) { const [hi, lo] = [parseInt(hex[1]!, 16), parseInt(hex[2]!, 16)]; return privateAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`); }
  if (isIP(v) === 4) {
    const [a, b] = v.split(".").map(Number) as [number, number];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (isIP(v) === 6) return v === "::" || v === "::1" || /^f[cd]/.test(v) || /^fe[89ab]/.test(v);
  return false;
}

type Resolve = (host: string) => Promise<string[]>;
const resolveHost: Resolve = async (h) => (await lookup(h, { all: true })).map((a) => a.address);

/** The addresses of a public host; throws when it is, or resolves to, one on this Mac or its network. Empty: it does not resolve. */
async function publicAddresses(hostname: string, resolve: Resolve): Promise<string[]> {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) throw new WebReadError(`rhobot does not open local addresses (${host}).`, { final: true });
  const addresses = isIP(host) ? [host] : await resolve(host).catch(() => [] as string[]);
  if (addresses.some(privateAddress)) throw new WebReadError(`rhobot does not open local or private network addresses (${host}).`, { final: true });
  return addresses;
}

/**
 * A page the agent picks the address of may not reach this Mac or its network (SSRF): an external page that injects
 * "read http://127.0.0.1:<port>/..." would otherwise get the answer of a local service back into the conversation.
 * Checked on every redirect hop, after DNS, so a public name pointing at 127.0.0.1 does not pass either.
 */
export async function assertPublicUrl(raw: string, resolve: Resolve = resolveHost): Promise<URL> {
  let url: URL;
  try { url = new URL(raw); } catch { throw new WebReadError(`Not a url: ${raw}`, { final: true }); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new WebReadError("web_read needs an http(s) url.", { final: true });
  await publicAddresses(url.hostname, resolve);
  return url;
}

/** Where the rendering browser may connect for a host: the same rule, held to the address that was checked. */
export async function publicAddress(host: string, resolve: Resolve = resolveHost): Promise<string> {
  const [address] = await publicAddresses(host, resolve);
  if (address === undefined) throw new WebReadError(`${host} does not resolve.`);
  return address;
}

export type BodyKind = "markdown" | "json" | "text" | "html" | "pdf" | "image" | "video";

/**
 * How a response body is read, by its content-type. Text that is not a page (raw.githubusercontent.com files, scripts,
 * feeds, READMEs past the GitHub API's size cap) comes back whole like JSON: rejecting it left a file readable nowhere.
 */
export function bodyKind(type: string): BodyKind {
  const t = type.toLowerCase();
  if (t.includes("pdf")) return "pdf";
  if (/^\s*image\/(png|jpeg|gif|webp)\b/.test(t)) return "image";
  if (/^\s*video\/(mp4|webm|quicktime)\b/.test(t)) return "video";
  if (/text\/(x-)?markdown/.test(t)) return "markdown";
  if (/[/+]json\b/.test(t)) return "json";
  if (t.trim() === "" || t.includes("html")) return "html";
  if (/^\s*text\//.test(t) || /^\s*application\/([\w.+-]*xml|(x-)?javascript|ecmascript|typescript|(x-)?yaml|toml|x-sh)\b/.test(t)) return "text";
  throw new WebReadError(`Not something web_read can show (content-type ${type}).`, { final: true });
}

type Fetched =
  | { kind: "pdf"; bytes: Uint8Array }
  | { kind: "video"; bytes: Uint8Array; mimeType: string }
  | { kind: "image"; data: string; mimeType: string }
  | { kind: "markdown" | "json" | "text" | "html"; body: string; finalUrl: string };

/** Fetches a url, following redirects by hand so check (assertPublicUrl) sees every hop before it is opened. */
export async function followPublic(url: string, init: RequestInit = {}, get: typeof fetch = fetch, check: (url: string) => Promise<unknown> = assertPublicUrl): Promise<{ res: Response; finalUrl: string }> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await check(current);
    const res = await get(current, { ...init, redirect: "manual" });
    const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (!location) return { res, finalUrl: current };
    await res.body?.cancel();
    current = new URL(location, current).toString();
  }
  throw new WebReadError(`Too many redirects from ${url}.`);
}

/** Fetches a public url and reads its body by kind. */
async function fetchPublic(url: string, ua = UA): Promise<Fetched> {
  const abort = new AbortController();
  let timer = setTimeout(() => abort.abort(new WebReadError(`No answer from ${url} within ${TIMEOUT_MS / 1000}s.`)), TIMEOUT_MS);
  try {
    const { res, finalUrl: current } = await followPublic(url, { signal: abort.signal, headers: { "user-agent": ua, accept: ACCEPT } });
    if (!res.ok) throw new WebReadError(`HTTP ${res.status}`, { status: res.status, final: res.status === 404 || res.status === 410, refused: [401, 403, 406, 429, 503].includes(res.status) });
    const type = res.headers.get("content-type") ?? "";
    // A PDF served as a plain download shows in its first bytes only.
    const download = /octet-stream|application\/(x-)?(force-)?download/i.test(type);
    const declared = download ? "pdf" : bodyKind(type);
    const large = declared === "pdf" || declared === "video";
    const limit = large ? MAX_LARGE_BYTES : MAX_BYTES;
    if (Number(res.headers.get("content-length") ?? "0") > limit) throw new WebReadError(`${url} is too large (${res.headers.get("content-length")} bytes).`, { final: true });
    if (large) {
      clearTimeout(timer);
      timer = setTimeout(() => abort.abort(new WebReadError(`The ${declared} at ${url} did not finish downloading.`)), LARGE_TIMEOUT_MS);
    }
    const buf = await res.arrayBuffer();
    if (buf.byteLength > limit) throw new WebReadError(`${url} is too large (${buf.byteLength} bytes).`, { final: true });
    if (declared === "pdf") {
      const { isPdf } = await import("../papers/pdf.ts");
      const bytes = new Uint8Array(buf);
      if (!isPdf(bytes)) throw new WebReadError(`${url} is ${download ? "a file web_read cannot show" : "named a PDF but is not one"} (content-type ${type}).`, { final: download });
      return { kind: "pdf", bytes };
    }
    if (declared === "video") return { kind: "video", bytes: new Uint8Array(buf), mimeType: type };
    if (declared === "image") return { kind: "image", data: Buffer.from(buf).toString("base64"), mimeType: type.split(";")[0]!.trim().toLowerCase() };
    const body = decodeBody(buf, type);
    // XHTML pages come as xml too.
    const kind = declared === "text" && /xml/i.test(type) && /<html[\s>]/i.test(body.slice(0, 2_000)) ? "html" : declared;
    return { kind, body, finalUrl: current };
  } finally {
    clearTimeout(timer);
  }
}

type Article = { title?: string; author?: string; published?: string; site?: string; wordCount: number; content: string; source: string };

const words = (s: string): number => s.split(/\s+/).filter(Boolean).length;

async function extract(body: string, finalUrl: string, markdown: boolean): Promise<Article> {
  if (markdown) {
    const content = body.trim();
    const title = /^#\s+(.+)$/m.exec(content)?.[1]?.trim();
    return { title, wordCount: words(content), content, source: "served markdown" };
  }
  const { parseHTML } = await import("linkedom");
  const { Defuddle } = await import("defuddle/node");
  const { document } = parseHTML(body);
  const r = await Defuddle(document, finalUrl, { markdown: true });
  return { title: r.title, author: r.author, published: r.published, site: r.site, wordCount: r.wordCount ?? 0, content: (r.content ?? "").trim(), source: "" };
}

/** A redirect to a challenge path, or a short body that only asks for JavaScript, cookies or a browser check: such a page
 * passes the word-count floor and would come back as if it were the article. */
export function looksLikeBotCheck(finalUrl: string, r: Pick<Article,"wordCount" | "content">): boolean {
  let path = "";
  try { path = new URL(finalUrl).pathname.toLowerCase(); } catch { /* keep empty */ }
  if (/(^|[/_-])(check|challenge|captcha|verify)([/_.-]|$)/.test(path)) return true;
  if (r.wordCount > 300) return false;
  return /enable javascript|enable cookies|checking your browser|verify you are (a )?human|are you a robot|just a moment|브라우저.{0,10}확인|자바스크립트.{0,10}(활성|허용)|로봇이 아닙니다/i.test(r.content);
}

/** Text to read, under an optional header every slice of it repeats. */
type Doc = { head: string; text: string };

const pageDoc = (r: Article,finalUrl: string): Doc => ({
  head: [r.title && `# ${r.title}`, [r.author && `author: ${r.author}`, r.published && `published: ${r.published}`, r.site && `site: ${r.site}`, `words: ${r.wordCount}`, r.source, `url: ${finalUrl}`].filter(Boolean).join(" · ")].filter(Boolean).join("\n"),
  text: r.content,
});

async function articleDoc(body: string, finalUrl: string, markdown: boolean, source?: string): Promise<Doc> {
  const r = await extract(body, finalUrl, markdown);
  if (looksLikeBotCheck(finalUrl, r)) throw new WebReadError("a bot-check page came instead of the article", { refused: true });
  if (r.wordCount < 50 || r.content === "") throw new WebReadError(`no article body in the page (${r.wordCount} words)`);
  return pageDoc(source === undefined ? r : { ...r, source }, finalUrl);
}

/** The article of a page that is only a shell around a frame of its own site (Naver blogs); undefined when there is none. */
async function framedDoc(body: string, finalUrl: string, get: (url: string) => Promise<Fetched>): Promise<Doc | undefined> {
  const { parseHTML } = await import("linkedom");
  const host = new URL(finalUrl).host;
  const src = [...parseHTML(body).document.querySelectorAll("frame[src], iframe[src]")]
    .map((f) => URL.parse(f.getAttribute("src") ?? "", finalUrl))
    .find((u) => u !== null && /^https?:$/.test(u.protocol) && u.host === host && u.href !== finalUrl);
  if (!src) return undefined;
  try {
    const got = await get(src.href);
    return got.kind === "html" ? await articleDoc(got.body, got.finalUrl, false, "read from the page's frame") : undefined;
  } catch {
    return undefined; // The page's own failure is the one to report, and the browser is still to come.
  }
}

/** The readers past a plain fetch. Which of them a thread has is its host's choice (tools.ts); fetch and render are here to be replaced in checks. */
export type Readers = {
  youtube?: (url: string, question?: string) => Promise<string>;
  /** The same app on a video file's bytes. */
  video?: (bytes: Uint8Array, mimeType: string, question: string) => Promise<string>;
  /** A search service's excerpts of the page; it learns the url. */
  excerpts?: (url: string) => Promise<string>;
  fetch?: (url: string, ua: string) => Promise<Fetched>;
  render?: (url: string) => Promise<Rendered>;
};

/** A url that carries a key of its own (a signed link, a login) is not handed to another service. */
export const carriesKey = (raw: string): boolean => {
  const u = URL.parse(raw);
  if (u === null) return true;
  return u.username !== "" || u.password !== "" || [...u.searchParams.keys()].some((k) => /token|secret|signature|password|credential|api[-_]?key|^(sig|key|auth|code|session)$/i.test(k));
};

/** A public url's content, by the first reader that gets it. */
async function readUrl(url: string, readers: Readers): Promise<Doc | Extract<Fetched, { kind: "pdf" | "image" | "video" }>> {
  const get = readers.fetch ?? fetchPublic;
  const tried: string[] = [];
  const failed = (reader: string, e: unknown): WebReadError | undefined => {
    if (e instanceof WebReadError && e.final) {
      const hint = lockedPostHint(url);
      throw hint === "" ? e : new WebReadError(`${e.message}: ${hint}say its text was not read.`, { status: e.status, final: true });
    }
    tried.push(`${reader}: ${(e instanceof Error ? e.message : String(e)).split("\n")[0]}`);
    return e instanceof WebReadError ? e : undefined;
  };
  let rateLimited = false;
  for (const ua of [UA, OWN_UA]) {
    try {
      const got = await get(url, ua);
      if (got.kind === "pdf" || got.kind === "image" || got.kind === "video") return got;
      // A public JSON API (Bluesky, Mastodon) or a plain-text file comes back as its raw body, so code_run can JSON.parse it.
      if (got.kind === "json" || got.kind === "text") return { head: "", text: got.body };
      try {
        return await articleDoc(got.body, got.finalUrl, got.kind === "markdown");
      } catch (e) {
        const framed = got.kind === "html" ? await framedDoc(got.body, got.finalUrl, (u) => get(u, ua)) : undefined;
        if (framed === undefined) throw e;
        return framed;
      }
    } catch (e) {
      const why = failed(ua === UA ? "fetch" : "fetch as rhobot", e);
      rateLimited = why?.status === 429;
      if (why?.refused !== true) break;
    }
  }
  // A site that asked for fewer requests does not get a browser's dozens.
  if (!rateLimited) {
    try {
      const shown = await (readers.render ?? (async (u) => (await import("./render.ts")).renderPage(u, publicAddress)))(url);
      if (shown.status >= 400) throw new WebReadError(`HTTP ${shown.status}`);
      try {
        return await articleDoc(shown.html, shown.finalUrl, false, "read in a browser");
      } catch (e) {
        // Not an article (a schedule, a list, an app): what the page shows is still its text.
        const text = shown.text.trim();
        if (text.length < 200 || looksLikeBotCheck(shown.finalUrl, { wordCount: words(text), content: text })) throw e;
        return pageDoc({ wordCount: words(text), content: text, source: "read in a browser: all visible text, menus included" }, shown.finalUrl);
      }
    } catch (e) {
      failed("browser", e);
    }
  }
  const { paperDoi, readPaper } = await import("../papers/papers.ts");
  let doi: string | undefined;
  try { doi = paperDoi(url); } catch { /* a malformed escape: no DOI in it */ }
  if (doi !== undefined) {
    try { return { head: "", text: await readPaper(doi) }; } catch (e) { failed("open-access copy", e); }
  }
  if (readers.excerpts !== undefined && !carriesKey(url)) {
    try {
      const text = (await readers.excerpts(url)).trim();
      if (text === "") throw new Error("empty");
      return { head: `[EXCERPTS, not the full text: parts of the page are missing where "..." stands. Say so when you use it. url: ${url}]`, text };
    } catch (e) { failed("excerpts", e); }
  }
  throw new WebReadError(`Could not read ${url} (${tried.join("; ")}). Its text was not read: ${lockedPostHint(url)}say so, or look for another source of the same content.`);
}

/** The public post API answers 401 or 404 for a protected account's post as it does for a deleted one; the user's own login may still open it. */
function lockedPostHint(raw: string): string {
  const u = URL.parse(raw);
  const id = u?.host === "api.fxtwitter.com" ? /\/(?:status|conversation)\/(\d+)/.exec(u.pathname)?.[1] : undefined;
  return id === undefined ? "" : `the account may be protected and followed by the user, so if you have ego_browser open https://x.com/i/status/${id} there before calling the post unreadable; else `;
}

/** The paper a bare id, a DOI or a paper page's url names; undefined for any other url, one that merely has a DOI in it included. */
export function paperRef(input: string): string | undefined {
  const t = input.trim();
  if (/^(arxiv:)?(\d{4}\.\d{4,5}|[a-z-]+(\.[a-z]{2})?\/\d{7})(v\d+)?$/i.test(t) || /^(doi:)?10\.\d{4,9}\/\S+$/i.test(t)) return t;
  const u = URL.parse(t);
  if (u === null) return undefined;
  const host = u.hostname.toLowerCase();
  if (/(^|\.)(arxiv|alphaxiv)\.org$/.test(host)) return /^\/(abs|pdf|html|overview)\/.*\d/.test(u.pathname) ? t : undefined;
  if (host === "huggingface.co") return /^\/papers\/\d{4}\.\d/.test(u.pathname) ? t : undefined;
  return /(^|\.)doi\.org$/.test(host) ? t : undefined;
}

/** An address written without its scheme ("arxiv.org/abs/2401.12345") as the https url it means; a paper's id or DOI and anything else stay as they are. */
export function withScheme(input: string): string {
  const t = input.trim();
  return paperRef(t) === undefined && /^([a-z0-9-]+\.)+[a-z]{2,}([/?#]|$)/i.test(t) ? `https://${t}` : t;
}

/** The address that carries the text: a Naver blog's desktop page is only a frame around the post, its mobile page is the post. */
const withText = (url: string): string => url.replace(/^https?:\/\/blog\.naver\.com(?=\/)/i, "https://m.blog.naver.com");

export type WebReadArgs = { url: string; pages?: string; page_image?: number; figure?: number; question?: string; at?: number; offset?: number; max_chars?: number };
export type WebImage = { data: string; mimeType: string; note?: string };

export async function readWeb(args: WebReadArgs, readers: Readers = {}): Promise<string | WebImage> {
  const { pages, page_image, figure, question, offset = 0, max_chars: maxChars = 60_000 } = args;
  const cut = ({ head, text }: Doc): string => {
    const slice = text.slice(offset, offset + maxChars);
    const rest = text.length - (offset + slice.length);
    return [head, slice, rest > 0 ? `[truncated: ${rest} more chars; call again with offset ${offset + slice.length}]` : ""].filter(Boolean).join("\n\n");
  };
  let url = withText(withScheme(args.url));
  const paper = paperRef(url);
  const ofPdf = pages !== undefined || page_image !== undefined;
  if (figure !== undefined) {
    if (paper === undefined) throw new WebReadError("figure is for arXiv papers; for a PDF use page_image.");
    const { fetchImage, listFigures } = await import("../papers/papers.ts");
    const figures = await listFigures(paper);
    if (figure === 0) return figures.length === 0 ? "No HTML figures for this paper; look at a PDF page with page_image." : JSON.stringify(figures.map((f) => ({ figure: f.index, caption: f.caption.slice(0, 400) })), null, 1);
    const found = figures.find((f) => f.index === figure);
    if (found === undefined) throw new WebReadError(`No figure ${figure}; the paper has ${figures.length}.`);
    return fetchImage(found.url);
  }
  if (paper !== undefined) {
    const { paperDoi, paperId, readPaper } = await import("../papers/papers.ts");
    if (!ofPdf) return cut({ head: "", text: await readPaper(paper) });
    if (paperDoi(paper) !== undefined) throw new WebReadError("pages and page_image need the PDF's own url; a DOI reads the open-access text.");
    url = `https://arxiv.org/pdf/${paperId(paper)}`;
  }
  if (readers.youtube !== undefined && !ofPdf) {
    const { isYouTubeUrl } = await import("../research/youtube.ts");
    if (isYouTubeUrl(url)) {
      let why: string;
      try {
        return cut({ head: `url: ${url}`, text: await readers.youtube(url, question) });
      } catch (e) {
        why = (e instanceof Error ? e.message : String(e)).split("\n")[0]!;
      }
      // The video's page still carries its description and, mostly, its captions.
      const page = await readUrl(url, readers).catch((e: unknown) => { throw new WebReadError(`The video could not be watched (${why}). ${e instanceof Error ? e.message : String(e)}`); });
      if (!("text" in page)) throw new WebReadError(`The video could not be watched (${why}).`);
      return cut({ head: `[NOT WATCHED (${why}): below is only the video page's text, its description and the captions when it has them, nothing of what is shown. A question was not answered: answer it from this text.]\n${page.head}`, text: page.text });
    }
  }
  const got = await readUrl(url, readers);
  if ("text" in got) {
    if (ofPdf) throw new WebReadError(`${url} is not a PDF; pages and page_image are for PDFs.`);
    return cut(got);
  }
  if (got.kind === "image") return { data: got.data, mimeType: got.mimeType };
  if (got.kind === "video") {
    let unanswered = "";
    if (question !== undefined && readers.video !== undefined) {
      try {
        return cut({ head: `[video watched by the Gemini app, picture and sound. url: ${url}]`, text: await readers.video(got.bytes, got.mimeType, question) });
      } catch (e) {
        unanswered = `[NOT WATCHED by the Gemini app (${(e instanceof Error ? e.message : String(e)).split("\n")[0]}): the question was not answered, only moments of the video follow.]\n`;
      }
    }
    const shown = await (await import("../media/frames.ts")).videoFrames(got.bytes, got.mimeType, args.at);
    return { ...shown, note: unanswered + shown.note };
  }
  const { pdfPageImage, pdfText } = await import("../papers/pdf.ts");
  return page_image === undefined ? pdfText(got.bytes, pages, maxChars) : pdfPageImage(got.bytes, page_image);
}

/** A PDF's bytes from a public url, for a caller that already knows it is one. */
export async function fetchPdf(url: string): Promise<Uint8Array> {
  const got = await fetchPublic(url.trim());
  if (got.kind !== "pdf") throw new WebReadError(`${url} is not a PDF.`);
  return got.bytes;
}

/** parallel-search web_fetch's answer as text: each page's title and excerpts. */
export function excerptText(raw: string): string {
  const results = (JSON.parse(raw) as { results?: { title?: string | null; publish_date?: string | null; excerpts?: string[] | null }[] }).results ?? [];
  return results.map((r) => [r.title && `# ${r.title}`, r.publish_date && `published: ${r.publish_date}`, ...(r.excerpts ?? [])].filter(Boolean).join("\n\n")).join("\n\n");
}
