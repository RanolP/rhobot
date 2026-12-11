/**
 * Read a web page as its main text in Markdown, locally and without an LLM: fetch the HTML, parse it with linkedom and
 * strip navigation, sidebars, comments and footers with defuddle (MIT, github.com/kepano/defuddle). Exists because the
 * other readers return excerpts (parallel web_fetch) or a model's summary (WebFetch), never the full text.
 */
const TIMEOUT_MS = 15_000;
const MAX_BYTES = 5 * 1024 * 1024;
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

export class WebReadError extends Error {
  override name = "WebReadError";
}

async function fetchHtml(url: string): Promise<{ html: string; finalUrl: string }> {
  if (!/^https?:\/\//i.test(url)) throw new WebReadError("web_read needs an http(s) url.");
  const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(TIMEOUT_MS), headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml" } });
  if (!res.ok) throw new WebReadError(`HTTP ${res.status} for ${url}; try WebFetch or browser_text.`);
  const type = res.headers.get("content-type") ?? "";
  if (/pdf/i.test(type)) throw new WebReadError("This url is a PDF; use pdf_read.");
  if (type !== "" && !/html|xml/i.test(type)) throw new WebReadError(`Not an HTML page (content-type ${type}).`);
  const length = Number(res.headers.get("content-length") ?? "0");
  if (length > MAX_BYTES) throw new WebReadError(`Page too large (${length} bytes).`);
  const buf = await res.arrayBuffer();
  if (buf.byteLength > MAX_BYTES) throw new WebReadError(`Page too large (${buf.byteLength} bytes).`);
  return { html: new TextDecoder().decode(buf), finalUrl: res.url || url };
}

export async function readPage(url: string, maxChars = 60_000, offset = 0): Promise<string> {
  const { html, finalUrl } = await fetchHtml(url);
  const { parseHTML } = await import("linkedom");
  const { Defuddle } = await import("defuddle/node");
  const { document } = parseHTML(html);
  const r = await Defuddle(document, finalUrl, { markdown: true });
  const content = (r.content ?? "").trim();
  if ((r.wordCount ?? 0) < 50 || content === "") {
    throw new WebReadError(`Extraction found no article body at ${finalUrl} (wordCount ${r.wordCount ?? 0}); the page is probably rendered by JavaScript or blocked. Use browser_text or WebFetch.`);
  }
  const head = [r.title && `# ${r.title}`, [r.author && `author: ${r.author}`, r.published && `published: ${r.published}`, r.site && `site: ${r.site}`, `words: ${r.wordCount}`, `url: ${finalUrl}`].filter(Boolean).join(" · ")].filter(Boolean).join("\n");
  const slice = content.slice(offset, offset + maxChars);
  const rest = content.length - (offset + slice.length);
  return `${head}\n\n${slice}${rest > 0 ? `\n\n[truncated: ${rest} more chars; call again with offset ${offset + slice.length}]` : ""}`;
}
