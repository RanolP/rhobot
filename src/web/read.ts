/**
 * Read a web page as its main text in Markdown, locally and without an LLM: fetch the HTML, parse it with linkedom and
 * strip navigation, sidebars, comments and footers with defuddle (MIT, github.com/kepano/defuddle). Exists because the
 * other readers return excerpts (parallel web_fetch) or a model's summary (WebFetch), never the full text.
 * Sites that serve Markdown on content negotiation (many docs sites) are asked for it first and returned as is.
 */
const TIMEOUT_MS = 15_000;
const MAX_BYTES = 5 * 1024 * 1024;
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const ACCEPT = "text/markdown, text/html;q=0.9, application/xhtml+xml;q=0.8, application/json;q=0.5";

export class WebReadError extends Error {
  override name = "WebReadError";
}

async function fetchPage(url: string): Promise<{ body: string; finalUrl: string; markdown: boolean; json: boolean }> {
  if (!/^https?:\/\//i.test(url)) throw new WebReadError("web_read needs an http(s) url.");
  const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(TIMEOUT_MS), headers: { "user-agent": UA, accept: ACCEPT } });
  if (!res.ok) throw new WebReadError(`HTTP ${res.status} for ${url}; try WebFetch or browser_text.`);
  const type = res.headers.get("content-type") ?? "";
  if (/pdf/i.test(type)) throw new WebReadError("This url is a PDF; use pdf_read.");
  const markdown = /text\/(x-)?markdown/i.test(type);
  const json = /[/+]json\b/i.test(type);
  if (!markdown && !json && type !== "" && !/html|xml/i.test(type)) throw new WebReadError(`Not an HTML page (content-type ${type}).`);
  const length = Number(res.headers.get("content-length") ?? "0");
  if (length > MAX_BYTES) throw new WebReadError(`Page too large (${length} bytes).`);
  const buf = await res.arrayBuffer();
  if (buf.byteLength > MAX_BYTES) throw new WebReadError(`Page too large (${buf.byteLength} bytes).`);
  return { body: new TextDecoder().decode(buf), finalUrl: res.url || url, markdown, json };
}

type Extract = { title?: string; author?: string; published?: string; site?: string; wordCount: number; content: string; source: string };

async function extract(body: string, finalUrl: string, markdown: boolean): Promise<Extract> {
  if (markdown) {
    const content = body.trim();
    const title = /^#\s+(.+)$/m.exec(content)?.[1]?.trim();
    return { title, wordCount: content.split(/\s+/).filter(Boolean).length, content, source: "served markdown" };
  }
  const { parseHTML } = await import("linkedom");
  const { Defuddle } = await import("defuddle/node");
  const { document } = parseHTML(body);
  const r = await Defuddle(document, finalUrl, { markdown: true });
  return { title: r.title, author: r.author, published: r.published, site: r.site, wordCount: r.wordCount ?? 0, content: (r.content ?? "").trim(), source: "" };
}

/** A redirect to a challenge path, or a short body that only asks for JavaScript, cookies or a browser check: such a page
 * passes the word-count floor and would come back as if it were the article. */
export function looksLikeBotCheck(finalUrl: string, r: Pick<Extract, "wordCount" | "content">): boolean {
  let path = "";
  try { path = new URL(finalUrl).pathname.toLowerCase(); } catch { /* keep empty */ }
  if (/(^|[/_-])(check|challenge|captcha|verify)([/_.-]|$)/.test(path)) return true;
  if (r.wordCount > 300) return false;
  return /enable javascript|enable cookies|checking your browser|verify you are (a )?human|are you a robot|just a moment|브라우저.{0,10}확인|자바스크립트.{0,10}(활성|허용)|로봇이 아닙니다/i.test(r.content);
}

export async function readPage(url: string, maxChars = 60_000, offset = 0): Promise<string> {
  const { body, finalUrl, markdown, json } = await fetchPage(url);
  // A public JSON API (Bluesky, Mastodon) comes back as its raw body, so code_run can JSON.parse it and page through.
  if (json) {
    const slice = body.slice(offset, offset + maxChars);
    const rest = body.length - (offset + slice.length);
    return rest > 0 ? `${slice}\n\n[truncated: ${rest} more chars; call again with offset ${offset + slice.length}]` : slice;
  }
  const r = await extract(body, finalUrl, markdown);
  if (looksLikeBotCheck(finalUrl, r)) {
    throw new WebReadError(`${finalUrl} is a bot-check page, not the article; use parallel web_fetch, WebFetch or browser_text.`);
  }
  if (r.wordCount < 50 || r.content === "") {
    throw new WebReadError(`Extraction found no article body at ${finalUrl} (wordCount ${r.wordCount}); the page is probably rendered by JavaScript or blocked. Use browser_text or WebFetch.`);
  }
  const meta = [r.author && `author: ${r.author}`, r.published && `published: ${r.published}`, r.site && `site: ${r.site}`, `words: ${r.wordCount}`, r.source, `url: ${finalUrl}`].filter(Boolean).join(" · ");
  const head = [r.title && `# ${r.title}`, meta].filter(Boolean).join("\n");
  const slice = r.content.slice(offset, offset + maxChars);
  const rest = r.content.length - (offset + slice.length);
  return `${head}\n\n${slice}${rest > 0 ? `\n\n[truncated: ${rest} more chars; call again with offset ${offset + slice.length}]` : ""}`;
}
