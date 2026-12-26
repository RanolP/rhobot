import { codeBlock } from "./highlight.ts";
import { chipMentions } from "./mentions.ts";
import { markdown } from "./whats-new.ts";

/** What a list with nothing to show says: "none" only once it was read; a failed read must not pass for an empty list. */
export const emptyLine = (read: boolean, failed: boolean, none: string): string => (read ? none : failed ? "지금은 읽지 못했어." : "불러오는 중…");

/** Message text to markup, in the browser:everything is escaped first, then only known tags, links and mentions come back. */
export const esc = (value: unknown): string =>
  String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

export const formatText = (text: string, format: "telegram" | "user" | "markdown"): string =>
  ownLinks(format === "markdown" ? markdown(text) : format === "telegram" ? telegramHtml(esc(text)) : autolink(chipMentions(esc(text))));

/**
 * The panel is opened under several hosts (loopback, a tunnel, a LAN address), so a link to one of its own pages must not
 * name one: the host's own address becomes a path, which opens wherever the reader is, in place like the app's other links.
 */
const ownLinks = (html: string): string =>
  html.replace(/<a href="(?:http:\/\/(?:127\.0\.0\.1|localhost):7333(?=[/"]))?(\/(?!\/)[^"]*|)"([^>]*)>/g, (_, path: string, rest: string) => `<a href="${path || "/"}"${rest.replace(/ target="_blank"| rel="noreferrer"/g, "")}>`);

const TG_TAGS = ["b", "strong", "i", "em", "u", "s", "code", "pre", "blockquote", "tg-spoiler"];
/**
 * The thread's own messages are written as Telegram HTML (<b>, <i>, <code>, <a href>...): on already escaped text, turn
 * exactly those tags back into markup, close any left open (so bold never leaks into the next message), and undo the
 * double escape of the entities the agent wrote (&amp;lt; shows as <).
 */
export function telegramHtml(escaped: string): string {
  const open: string[] = [];
  let out = escaped.replace(/&lt;(\/?)([a-z-]+)((?:\s+href=&quot;(?:https?:\/\/|\/(?!\/))[^&\s]*(?:&amp;[^&\s]*)*&quot;|\s+class=&quot;language-[\w+-]+&quot;)?)&gt;/g, (whole, close: string, tag: string, attr: string) => {
    const lang = attr.includes("class=");
    if (tag === "a" ? lang || (close === "" && attr === "") : !TG_TAGS.includes(tag) || (attr !== "" && !(tag === "code" && lang && close === ""))) return whole;
    if (close === "") { open.push(tag); return lang ? `<code${attr.replace(/&quot;/g, '"')}>` : tag === "a" ? `<a${attr.replace(/&quot;/g, '"')} target="_blank" rel="noreferrer">` : tag === "tg-spoiler" ? '<span class="spoiler">' : `<${tag}>`; }
    const at = open.lastIndexOf(tag);
    if (at === -1) return "";
    const closing = open.splice(at).reverse().map((t) => (t === "tg-spoiler" ? "</span>" : `</${t}>`));
    return closing.join("");
  });
  out += open.reverse().map((t) => (t === "tg-spoiler" ? "</span>" : `</${t}>`)).join("");
  out = out.replace(/&amp;(lt|gt|amp|quot|#39);/g, "&$1;");
  return autolink(out.replace(/<pre>\s*<code class="language-([\w+-]+)">([^<]*)<\/code>\s*<\/pre>/g, (_, lang: string, body: string) => codeBlock(body, lang)));
}

/**
 * Bare http(s) URLs in rendered HTML (footnotes like "[1]: https://...") become links. Only text between tags is
 * touched, never inside an existing <a>, and trailing punctuation that ends a sentence stays outside the link.
 */
export function autolink(html: string): string {
  let inLink = 0;
  return html.split(/(<[^>]*>)/).map((part) => {
    if (part.startsWith("<")) {
      if (/^<a[\s>]/i.test(part)) inLink++;
      else if (/^<\/a>/i.test(part)) inLink = Math.max(0, inLink - 1);
      return part;
    }
    if (inLink > 0) return part;
    return part.replace(/https?:\/\/(?:[^\s<>"'&]|&amp;)+/g, (url) => {
      const tail = /[.,;:!?)\]]+$/.exec(url)?.[0] ?? "";
      const href = url.slice(0, url.length - tail.length);
      return `<a href="${href}" data-autolink target="_blank" rel="noreferrer" title="${href}">${shortUrl(href)}</a>${tail}`;
    });
  }).join("");
}

/** A raw URL shown short until its page title arrives: host and path without the query, cut to a readable length. */
function shortUrl(escapedHref: string): string {
  const bare = escapedHref.replace(/^https?:\/\/(www\.)?/, "").replace(/[?#].*$/, "").replace(/\/$/, "");
  return bare.length > 48 ? `${bare.slice(0, 47)}…` : bare;
}
