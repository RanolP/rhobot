import type { Event } from "../orchestrator/event.ts";
import type { Rule } from "../orchestrator/pipeline.ts";
import type { Interface, Submit } from "./interface.ts";
import { FILE_TIMEOUT_MS, steadyFetch } from "./net.ts";
import { publicLeak } from "./discord-dm.ts";
import { slackLink } from "../tools/guest/index.ts";
import { SLACK } from "../threads/origins.ts";
import { StepMessages, type StepMessage } from "../threads/writing.ts";
import { readFileSync } from "node:fs";
import { keepNothing, type Keep } from "../durable/kept.ts";
import type { SecretStore } from "../config/secrets.ts";
import type { Addressed } from "./slack-addressed.ts";
import { QuietTalks, type Quiet, type Said, type Talk } from "./slack-quiet.ts";

const API = "https://slack.com/api";
/** Slack cuts a message's text near 40k; parts stay well under it and on line breaks. */
const MAX_LEN = 3500;
/** How long a free-text question waits for the owner's next DM to be its answer. */
const INPUT_TTL_MS = 30 * 60_000;
/** How long after the steps appeared (and notified) the user is taken to be still looking, so the answer may replace them in place. */
const WATCHING_MS = 60_000;
/** How long a button press may stay unacknowledged. */
const PRESS_ANSWER_MS = 2_500;
/** How many of a channel's own latest messages are read as one talk. */
const CHANNEL_CONTEXT = 20;
/** A Slack thread is read whole; past this many messages, its first one and the latest. */
const THREAD_MAX = 100;
/**
 * The bot speaks in the lounge on its own only on a plain cron (Asia/Seoul): weekdays at LOUNGE_CRON_MINUTE it may join the
 * chatter heard since the last run, and on LOUNGE_NEWS_WEEKDAY that run is the news/monologue instead. No message, the
 * bot's own or anyone's, starts a turn: the earlier message-triggered cooldown lived in memory and restarted with every
 * deploy, so it fired far more often than it said.
 */
export const LOUNGE_CRON_MINUTE = 15 * 60;
export const LOUNGE_NEWS_WEEKDAY = 3;
export function loungeCron(now: number): "news" | "chatter" | undefined {
  const { minute, weekday } = seoulClock(now);
  if (weekday === 0 || weekday === 6 || minute !== LOUNGE_CRON_MINUTE) return undefined;
  return weekday === LOUNGE_NEWS_WEEKDAY ? "news" : "chatter";
}

/** A Slack timestamp's hour and weekday in Asia/Seoul (UTC+9, no DST). */
export function seoulClock(now: number): { day: string; hour: number; minute: number; weekday: number } {
  const d = new Date(now + 9 * 3_600_000);
  return { day: d.toISOString().slice(0, 10), hour: d.getUTCHours(), minute: d.getUTCHours() * 60 + d.getUTCMinutes(), weekday: d.getUTCDay() };
}


type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Slack takes mrkdwn; the agent writes Telegram HTML (or mrkdwn directly). Telegram's &lt; &gt; &amp; are what Slack wants
 * too, so entities stay. Only tag-shaped <...> go: Slack's own <https://..|text>, <@U..> and <#C..> stay. A broadcast
 * (<!channel>, <!here>, <!everyone>, a user group) is defused: what a guest's question talks the bot into must not ping a channel.
 */
/**
 * Slack only renders *x* / _x_ / ~x~ when the markers sit at a word boundary: "_한글_조사" stays literal. A zero-width
 * space between a marker and a touching letter or digit gives Slack that boundary without a visible gap.
 */
function flank(mark: string, body: string, before: string | undefined, after: string | undefined): string {
  const touches = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}]/u.test(c);
  const zw = "​";
  return `${touches(before) ? zw : ""}${mark}${body}${mark}${touches(after) ? zw : ""}`;
}

export function htmlToSlack(html: string): string {
  return html
    .replace(/<a\s+href="([^"]*)"[^>]*>(.*?)<\/a>/gis, (_m, href: string, text: string) => (text === href ? `<${href}>` : `<${href}|${text.replace(/[|>]/g, "")}>`))
    .replace(/<pre>\s*<code[^>]*>(.*?)<\/code>\s*<\/pre>/gis, (_m, body: string) => `\`\`\`${body}\`\`\``)
    .replace(/<\/?pre>/gi, "```")
    .replace(/<(b|strong)>(.*?)<\/\1>/gis, (m, _t, body: string, at: number, all: string) => flank("*", body, all[at - 1], all[at + m.length]))
    .replace(/<(i|em)>(.*?)<\/\1>/gis, (m, _t, body: string, at: number, all: string) => flank("_", body, all[at - 1], all[at + m.length]))
    .replace(/<(s|strike|del)>(.*?)<\/\1>/gis, (m, _t, body: string, at: number, all: string) => flank("~", body, all[at - 1], all[at + m.length]))
    .replace(/<\/?(b|strong)>/gi, "*")
    .replace(/<\/?(i|em)>/gi, "_")
    .replace(/<\/?(s|strike|del)>/gi, "~")
    .replace(/<\/?code>/gi, "`")
    .replace(/<blockquote[^>]*>(.*?)<\/blockquote>/gis, (_m, body: string) => body.split("\n").map((l) => `> ${l}`).join("\n"))
    .replace(/<\/?[a-zA-Z][\w-]*(\s[^>]*)?\/?>/g, "")
    // A Slack link the model escaped as Telegram HTML (&lt;url|name&gt;) showed as literal text.
    .replace(/&lt;(https?:[^|\s]+?)(?:\|(.*?))?&gt;/g, (_m, href: string, t: string | undefined) => (t === undefined ? `<${href}>` : `<${href}|${t.replace(/[|>]/g, "")}>`))
    // A Markdown link and "name (url)" are what a model writes when it forgets Slack's <url|name>.
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, (_m, t: string, href: string) => `<${href}|${t.replace(/[|>]/g, "")}>`)
    .replace(/(^|\n)([¹²³⁴⁵⁶⁷⁸⁹⁰]+ )([^\n<(]+?) \((https?:\/\/[^)\s]+)\)(?=\n|$)/g, (_m, lead: string, num: string, t: string, href: string) => `${lead}${num}<${href}|${t.replace(/[|>]/g, "")}>`)
    .replace(/\*\*(.+?)\*\*/g, (m, body: string, at: number, all: string) => flank("*", body, all[at - 1], all[at + m.length]))
    .replace(/<!(channel|here|everyone)(\|[^>]*)?>/gi, "@$1")
    .replace(/<!subteam\^[^>]*>/gi, "@group");
}

/**
 * Slack's mrkdwn does not render a style touching a letter ("_한글_조사"), and a zero-width space does not help. flank()
 * marks those spots with one; a part that has one goes as a rich_text block, which styles text spans with no word rule.
 * Undefined when the part has no such spot (plain mrkdwn renders it as is).
 */
export function slackRichText(mrkdwn: string): Json | undefined {
  if (!mrkdwn.includes("​")) return undefined;
  // A code block and a quote are containers of their own in rich_text; inside a section "> " and ``` are literal text.
  const out: Json[] = [];
  const add = (type: string, elements: Json[]) => { if (elements.length > 0) out.push({ type, elements }); };
  mrkdwn.split(/```([\s\S]*?)```/).forEach((piece, i, all) => {
    if (i % 2 === 1) return add("rich_text_preformatted", piece.trim() === "" ? [] : [{ type: "text", text: unescapeSlack(piece.replace(/^\n|\n$/g, "")) }]);
    // The line breaks next to a container are its own edges, not blank lines.
    const lines = piece.split("\n");
    if (i > 0 && lines[0] === "") lines.shift();
    if (i < all.length - 1 && lines.at(-1) === "") lines.pop();
    for (let from = 0, to = 0; from < lines.length; from = to) {
      const quoted = QUOTE_LINE.test(lines[from] as string);
      while (to < lines.length && QUOTE_LINE.test(lines[to] as string) === quoted) to++;
      const run = lines.slice(from, to);
      add(quoted ? "rich_text_quote" : "rich_text_section", slackInline(run.map((l) => (quoted ? l.replace(QUOTE_LINE, "") : l)).join("\n")));
    }
  });
  return { type: "rich_text", elements: out };
}

const QUOTE_LINE = /^(?:>|&gt;) ?/;
/** Slack's own entities stay escaped in mrkdwn; rich_text text is literal, and has no use for flank()'s zero-width spaces. */
const unescapeSlack = (t: string): string => t.replace(/\u200b/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/**
 * One run of mrkdwn as rich_text inline elements: styles, links, mentions. A mark counts only at a word boundary, as in
 * mrkdwn ("2/5~2/6, 3~5" is no strike); one meant to touch a letter has flank()'s zero-width space there.
 */
function slackInline(src: string, style: Json = {}): Json[] {
  const elements: Json[] = [];
  const add = (e: Json, own: Json = style) => elements.push(Object.keys(own).length === 0 ? e : { ...e, style: own });
  const text = (t: string, own?: Json) => { const plain = unescapeSlack(t); if (plain !== "") add({ type: "text", text: plain }, own); };
  // A bare URL is a link in mrkdwn but literal text in rich_text, so it gets its own link element here.
  const re = /`([^`\n]+)`|<@(U[A-Z0-9]+)>|<#(C[A-Z0-9]+)(?:\|[^>]*)?>|<(https?:[^|>]+)(?:\|([^>]*))?>|(?<![\p{L}\p{N}])\*(?!\s)([^*\n]+)(?<!\s)\*(?![\p{L}\p{N}])|(?<![\p{L}\p{N}_])_(?!\s)([^_\n]+)(?<!\s)_(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}])~(?!\s)([^~\n]+)(?<!\s)~(?![\p{L}\p{N}])|(https?:\/\/[^\s<>()\u200b]+[^\s<>().,!?\u200b])/gu;
  let at = 0;
  for (const m of src.matchAll(re)) {
    text(src.slice(at, m.index));
    at = m.index + m[0].length;
    if (m[1] !== undefined) text(m[1], { ...style, code: true });
    else if (m[2] !== undefined) add({ type: "user", user_id: m[2] });
    else if (m[3] !== undefined) add({ type: "channel", channel_id: m[3] });
    else if (m[4] !== undefined) add(m[5] === undefined ? { type: "link", url: m[4] } : { type: "link", url: m[4], text: unescapeSlack(m[5]) });
    else if (m[6] !== undefined) elements.push(...slackInline(m[6], { ...style, bold: true }));
    else if (m[7] !== undefined) elements.push(...slackInline(m[7], { ...style, italic: true }));
    else if (m[8] !== undefined) elements.push(...slackInline(m[8], { ...style, strike: true }));
    else if (m[9] !== undefined) add({ type: "link", url: m[9] });
  }
  text(src.slice(at));
  return elements;
}

/** The app_id a Socket Mode URL carries (wss://…/link/?ticket=…&app_id=A…), if any. */
export function socketAppId(url: string): string | undefined {
  try {
    return new URL(url).searchParams.get("app_id") ?? undefined;
  } catch {
    return undefined;
  }
}

/** A warning when the bot token and the app-level token belong to different apps (events then go to the other app). */
export function appTokenMismatch(botApp: string | undefined, socketApp: string | undefined): string | undefined {
  // The socket URL's app_id is an opaque hash, not the A… id the bot reports, so the two cannot be compared.
  if (socketApp !== undefined && !/^A[A-Z0-9]+$/.test(socketApp)) return undefined;
  if (botApp === undefined || socketApp === undefined) return socketApp === undefined ? undefined : `socket is app ${socketApp} (bot's app unknown)`;
  return botApp === socketApp ? undefined : `app token is for app ${socketApp} but the bot token is app ${botApp}: no events will arrive; store the app-level token of ${botApp}`;
}

/** Every bot scope the features use, so a restart names what is missing at once instead of one failure at a time. */
export const SLACK_SCOPES = ["app_mentions:read", "chat:write", "chat:write.customize","im:history", "im:read", "im:write", "reactions:write", "users:read", "channels:history", "groups:history", "files:write", "files:read", "code_channels:manage"] as const;
/**
 * The name the bot's messages show. Slack fixes the bot user's display name at install and its manifest refuses non-ASCII
 * there, so a Korean name goes on each message instead (chat.postMessage username, needs chat:write.customize; without
 * that scope Slack ignores it and the bot user's own name shows).
 */
export const SLACK_BOT_NAME = "이오치 마리";
/** The lounge also joins its channel. */
export const SLACK_LOUNGE_SCOPES = ["channels:join", "channels:read"] as const;

/** The scopes a token lacks, given its x-oauth-scopes header (comma-separated). */
export function missingScopes(header: string, lounge: boolean): string[] {
  const have = new Set(header.split(",").map((s) => s.trim()).filter(Boolean));
  return [...SLACK_SCOPES, ...(lounge ? SLACK_LOUNGE_SCOPES : [])].filter((s) => !have.has(s));
}

/** Slack's text as the agent reads it: the bot's own mention gone, entities decoded, <url|text> as text (url). */
export function slackToPlain(text: string, botId: string | undefined): string {
  return (botId === undefined ? text : text.replaceAll(`<@${botId}>`, ""))
    .replace(/<(https?:[^|>]+)\|([^>]+)>/g, "$2 ($1)")
    .replace(/<(https?:[^>]+)>/g, "$1")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
    .trim();
}

/** A message a person typed: plain, or with a file attached (Slack gives that one a subtype of its own). Edits, joins and the like are not. */
const isSaid = (m: Json): boolean => m["subtype"] === undefined || m["subtype"] === "file_share";

/** A message's files as lines the agent reads: an image with the id slack_image opens, anything else by name. */
export function slackFileMarks(files: unknown): string {
  return (Array.isArray(files) ? files : []).filter(isRecord).map((f) => {
    const name = String(f["name"] ?? f["title"] ?? "file").replace(/[[\]\n]/g, " ");
    return String(f["mimetype"] ?? "").startsWith("image/") && typeof f["id"] === "string" ? `[이미지: ${name} (slack_image ${f["id"]})]` : `[파일: ${name}]`;
  }).join("\n");
}

/** What a message says: its words (cut at max), then its files, so a cut never drops an image. */
function slackSaid(m: Json, botId: string | undefined, max = Infinity): string {
  return [slackToPlain(typeof m["text"] === "string" ? m["text"] : "", botId).slice(0, max), slackFileMarks(m["files"])].filter((t) => t !== "").join("\n");
}

/** The image types a model takes, and how large an original may be before Slack's own 1024px copy is used instead. */
const VIEWABLE = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const IMAGE_MAX_BYTES = 3_500_000;
const IMAGE_MAX_SIDE = 2_000;

/** Which copy of an image file to fetch: the original while a model takes it, else Slack's largest thumbnail. Only Slack's own hosts: the bot token goes along. */
export function slackImageUrl(file: Json): string | undefined {
  const fits = VIEWABLE.has(String(file["mimetype"])) && Number(file["size"] ?? 0) <= IMAGE_MAX_BYTES && Math.max(Number(file["original_w"] ?? 0), Number(file["original_h"] ?? 0)) <= IMAGE_MAX_SIDE;
  const urls = [...(fits ? [file["url_private"]] : []), file["thumb_1024"], file["thumb_960"], file["thumb_720"], file["thumb_480"], file["thumb_360"]];
  return urls.find((u): u is string => {
    const at = typeof u === "string" ? URL.parse(u) : null;
    return at !== null && at.protocol === "https:" && (at.hostname === "slack.com" || at.hostname.endsWith(".slack.com"));
  });
}

/**
 * The POST body for a Web API call. Read methods (conversations.replies/history, users.info) refuse a JSON body with
 * invalid_arguments, while every method takes form fields; so a body of plain values goes as a form, and only one carrying
 * structure (blocks, attachments) goes as JSON, which the write methods that need it accept.
 */
export function slackBody(body: Record<string, unknown>): { body: string; headers: Record<string, string> } {
  const flat = Object.values(body).every((v) => v === undefined || v === null || typeof v !== "object");
  if (!flat) return { body: JSON.stringify(body), headers: { "Content-Type": "application/json; charset=utf-8" } };
  const form = new URLSearchParams();
  for (const [k, v] of Object.entries(body)) if (v !== undefined && v !== null) form.set(k, String(v));
  return { body: form.toString(), headers: { "Content-Type": "application/x-www-form-urlencoded" } };
}

/** A Slack permalink's channel and message ts (p1797394048410839 → 1797394048.410839), and the thread it sits in when the link says so. */
export function parsePermalink(url: string): { channel: string; ts: string; threadTs?: string } | undefined {
  const at = slackLink(url);
  return at?.ts === undefined ? undefined : { ...at, ts: at.ts };
}

type SlackFile = { name: string; caption: string; data: Uint8Array<ArrayBuffer>; content?: string };

/** What a send_file event carries, read into bytes: a local path or inline text. */
function slackFile(p: Json): SlackFile {
  const path = typeof p["path"] === "string" ? p["path"] : undefined;
  const content = typeof p["content"] === "string" ? p["content"] : undefined;
  if (path === undefined && content === undefined) throw new Error("slack: a file without content or path");
  const name = typeof p["fileName"] === "string" ? p["fileName"] : (path?.split("/").pop() ?? "file");
  const data = new Uint8Array(content !== undefined ? Buffer.from(content, "utf8") : readFileSync(path as string));
  return { name, caption: typeof p["caption"] === "string" ? p["caption"] : "", data, ...(content === undefined ? {} : { content }) };
}

function chunks(text: string): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > MAX_LEN) {
    const nl = rest.lastIndexOf("\n", MAX_LEN);
    const cut = nl > MAX_LEN / 2 ? nl : MAX_LEN;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, "");
  }
  if (rest !== "") out.push(rest);
  return out;
}

/** A section block's text limit. */
const SECTION_MAX = 3000;
/** An actions block holds at most 25 elements; a button label is cut at 75 characters. */
const MAX_BUTTONS = 25;
const label = (s: string) => (s.length > 75 ? `${s.slice(0, 74)}…` : s);

/**
 * The Block Kit actions block for a message: one button per decision option and the link button, or undefined when there
 * is neither. The request id rides in block_id and the option itself in value (the label may be cut), so a click is answered without any state
 * kept here (and still after a restart). The first option is primary, as Discord's first button.
 */
export function slackButtons(request: { id: string; options: string[] } | undefined, link: { text: string; url: string } | undefined): Json | undefined {
  const elements: Json[] = [];
  if (request !== undefined) {
    request.options.slice(0, MAX_BUTTONS).forEach((o, i) => elements.push({ type: "button", action_id: `decision:${i}`, value: o.slice(0, 2000), text: { type: "plain_text", text: label(o) }, ...(i === 0 ? { style: "primary" } : {}) }));
  }
  if (link !== undefined && /^https?:\/\//.test(link.url) && link.url.length <= 3000 && elements.length < MAX_BUTTONS) {
    elements.push({ type: "button", action_id: "link", url: link.url, text: { type: "plain_text", text: label(link.text) } });
  }
  if (elements.length === 0) return undefined;
  return { type: "actions", block_id: request === undefined ? `link:${Date.now()}` : `decision:${request.id}`, elements };
}

/** A decision click out of a block_actions payload: the request id, the chosen option and where its message is. */
export function slackDecision(payload: Json): { user: string; requestId: string; index: number; channel: string; ts: string; at: string; text: string; choice: string } | undefined {
  if (payload["type"] !== "block_actions" || !Array.isArray(payload["actions"])) return undefined;
  const action = payload["actions"].find(isRecord);
  const id = /^decision:(\d+)$/.exec(String(action?.["action_id"] ?? ""))?.[1];
  const requestId = /^decision:(.+)$/.exec(String(action?.["block_id"] ?? ""))?.[1];
  const user = isRecord(payload["user"]) ? payload["user"]["id"] : undefined;
  const channel = isRecord(payload["channel"]) ? payload["channel"]["id"] : isRecord(payload["container"]) ? payload["container"]["channel_id"] : undefined;
  const message = isRecord(payload["message"]) ? payload["message"] : {};
  const ts = message["ts"] ?? (isRecord(payload["container"]) ? payload["container"]["message_ts"] : undefined);
  const choice = action?.["value"];
  if (id === undefined || requestId === undefined || typeof user !== "string" || typeof channel !== "string" || typeof ts !== "string" || typeof choice !== "string") return undefined;
  return { user, requestId, index: Number(id), channel, ts, at: String(action?.["action_ts"] ?? ts), text: typeof message["text"] === "string" ? message["text"] : "", choice };
}

/**
 * What someone did in a block the agent sent (send_blocks), in words the agent reads: a question block's answers, or the
 * element with what was picked and any input values beside it. undefined for a decision button (slackDecision) or a plain link.
 */
export function slackPress(payload: Json): { user: string; channel: string; ts: string; threadTs?: string; at: string; text: string } | undefined {
  if (payload["type"] !== "block_actions" || !Array.isArray(payload["actions"])) return undefined;
  const action = payload["actions"].find(isRecord);
  const user = isRecord(payload["user"]) ? payload["user"]["id"] : undefined;
  const container = isRecord(payload["container"]) ? payload["container"] : {};
  const channel = isRecord(payload["channel"]) ? payload["channel"]["id"] : container["channel_id"];
  const message = isRecord(payload["message"]) ? payload["message"] : {};
  const ts = message["ts"] ?? container["message_ts"];
  const id = String(action?.["action_id"] ?? "");
  if (action === undefined || typeof user !== "string" || typeof channel !== "string" || typeof ts !== "string" || id === "link" || id.startsWith("decision:")) return undefined;
  /** A link button opens its page by itself; Slack still reports the click, and its url is only in the message's blocks. */
  const isLink = (v: unknown): boolean => (Array.isArray(v) ? v.some(isLink) : isRecord(v) && ((v["action_id"] === id && typeof v["url"] === "string") || Object.values(v).some(isLink)));
  if (typeof action["url"] === "string" || isLink(message["blocks"])) return undefined;
  const threadTs = message["thread_ts"] ?? container["thread_ts"];
  const where = { user, channel, ts, ...(typeof threadTs === "string" ? { threadTs } : {}), at: String(action["action_ts"] ?? ts) };
  if (id === "ask_user_question_submit") {
    let answers: unknown;
    try {
      answers = JSON.parse(String(action["value"]));
    } catch {
      answers = undefined;
    }
    if (isRecord(answers)) return { ...where, text: `[질문 답]\n${Object.entries(answers).map(([q, a]) => `- ${q}: ${String(a) || "(건너뜀)"}`).join("\n")}` };
  }
  const label = isRecord(action["text"]) ? String(action["text"]["text"] ?? "") : "";
  const picked = Object.fromEntries(Object.entries(action).filter(([k]) => k === "value" || k.startsWith("selected_") || k === "rich_text_value"));
  const form = isRecord(payload["state"]) && isRecord(payload["state"]["values"]) && Object.keys(payload["state"]["values"]).length > 0 ? `\n입력값: ${JSON.stringify(payload["state"]["values"])}` : "";
  return { ...where, text: `[블록 누름] ${label || id} ${JSON.stringify({ action_id: id, ...picked })}${form}`.slice(0, 4000) };
}

/** A few emoji the agent reacts with, as Slack's reaction names; anything else is skipped (Slack takes names, not characters). */
const REACTIONS: Record<string, string> = { "👌": "ok_hand", "👍": "+1", "👀": "eyes", "✅": "white_check_mark", "🙏": "pray", "❤️": "heart", "🎉": "tada", "🤔": "thinking_face", "😂": "joy", "🔥": "fire", "👏": "clap", "🫡": "saluting_face" };

/** 👀 → ✅, the ✅ first: with the 👀 gone before it, the message's reaction row vanishes and comes back, and the channel jumps twice. */
export async function seenToDone(call: (method: string, body: Json) => Promise<unknown>, channel: string, timestamp: string): Promise<void> {
  await call("reactions.add", { channel, timestamp, name: "white_check_mark" }).catch(() => {});
  await call("reactions.remove", { channel, timestamp, name: "eyes" }).catch(() => {});
}

/**
 * Addresses: "dm:<channel>" is the owner's DM with the bot (the Slack main conversation); "guest:<channel>:<thread ts>" is a
 * mention in a channel, answered in that Slack thread by a one-shot guest thread (src/threads/guest.ts); "code:<channel>" is
 * a Slack code channel, one lasting guest thread for the whole channel.
 */
function addressOf(payload: Json): string | undefined {
  const channel = payload["channel"];
  if (typeof channel !== "string") return undefined;
  if (payload["codeChannel"] === true) return `code:${channel}`;
  if (payload["guest"] === true && typeof payload["threadTs"] === "string") return `guest:${channel}:${payload["threadTs"]}`;
  // A lounge post (the daily news) goes to the channel itself, not into a thread.
  if (payload["guest"] === true) return `guest:${channel}`;
  return `dm:${channel}`;
}

/**
 * The owner's Slack DMs are one main conversation, apart from Telegram's and Discord's (as discordMainRule); a mention
 * from anyone in a channel opens its own guest thread, never the main one. A code channel's messages go on in the thread
 * already open for that channel (codeThread finds it by address).
 */
export function slackRule(main: () => string | undefined, unclaimed: (event: Event) => void, codeThread: (address: string) => string | undefined = () => undefined): Rule {
  return {
    name: "slack",
    evaluate(event) {
      if (event.source !== SLACK || event.threadId !== undefined || !isRecord(event.payload)) return "pass";
      const address = addressOf(event.payload);
      if (address === undefined) return "pass";
      if (event.type === "slack.mention") {
        const open = event.payload["codeChannel"] === true ? codeThread(address) : undefined;
        return { route: open !== undefined ? { thread: open } : { newThread: { interface: SLACK, address } } };
      }
      if (event.type !== "slack.message") return "pass";
      const thread = main();
      if (thread !== undefined) return { route: { thread } };
      unclaimed(event);
      return { route: { newThread: { interface: SLACK, address } } };
    },
  };
}

/** The keyring entry of the owner's latest search token. */
const SEARCH_TOKEN = "slack-search-token";

/** botToken: xoxb- (chat:write and the read scopes); appToken: xapp- with connections:write, for Socket Mode; ownerId: the owner's Slack member id. */
export type SlackOptions = {
  botToken: string; appToken: string; ownerId?: string; log: (message: string) => void;
  /** Lounge channels: the bot joins them, posts the weekday AI news there and now and then joins their chatter, bots' included. */
  lounge?: string[];
  /** Whether the bot also posts the weekday AI news in the lounge (off: it only joins the chatter). */
  loungeNews?: boolean;
  /** Judges whether a message nobody @mentioned is said to the bot (lounge talk, replies in a thread it spoke in). */
  addressed?: Addressed;
  /** Where what the bot remembers between messages (an open question, 👀 to take off, the lounge's talk) outlives a restart. */
  keep?: Keep;
  /** The keyring, for the search token Slack hands out; without one it lasts as long as the process (checks). */
  secrets?: SecretStore;
  /** The open thread of an address, if any: a code channel with none gets its recent talk along; a guest's still open is still answering. */
  openThread?: (address: string) => string | undefined;
  /** How long a channel's talk must be silent before it is read (checks shorten it). */
  quiet?: Quiet;
};

/** What opening a code channel needs: the message it grows out of, its name, and the work to start there. */
export type CodeChannelRequest = { channel: string; messageId: string; threadTs?: string; name: string; brief: string; asker?: string; askerIsOwner?: boolean };

/** Whether conversations.info describes a code channel (Slack's documented check; properties.code_channel may be empty on a new one). */
export function isCodeChannel(info: Json): boolean {
  const properties = isRecord(info["channel"]) && isRecord(info["channel"]["properties"]) ? info["channel"]["properties"] : {};
  return isRecord(properties["record_channel"]) && properties["record_channel"]["record_type"] === "agent_channel";
}

/** On every (re)connect the bot looks this far back for mentions it missed while it was down, instead of waiting for Slack's retry. */
export const CATCHUP_MS = 10 * 60_000;

/**
 * The mentions a catch-up still owes an answer: messages that mention the bot, from a person, not yet taken, and with no bot
 * reply after them in their thread. `thread` is every message of that thread (or just the message, when it has none).
 */
export function missedMentions(msgs: Json[], thread: (m: Json) => Json[], botId: string, botAppId: string | undefined, heard: (ts: string) => boolean): Json[] {
  const byBot = (m: Json) => m["user"] === botId || (botAppId !== undefined && m["app_id"] === botAppId);
  return msgs.filter((m) => {
    const ts = String(m["ts"]);
    if (typeof m["user"] !== "string" || m["bot_id"] !== undefined || !isSaid(m) || byBot(m)) return false;
    if (!String(m["text"] ?? "").includes(`<@${botId}>`) || heard(ts)) return false;
    return !thread(m).some((r) => byBot(r) && Number(r["ts"]) > Number(ts));
  });
}

/**
 * Where a person last wrote in a channel: the root of that message's thread (itself when top-level) and whether it was a
 * reply. `msgs` is the channel's history (top-level messages); its latest_reply counts the bot's replies too, so it only
 * bounds which threads are worth reading, newest first.
 */
export async function lastTalk(msgs: Json[], replies: (root: string) => Promise<Json[]>, person: (user: string) => boolean): Promise<{ root: string; threaded: boolean } | undefined> {
  const said = (m: Json) => typeof m["user"] === "string" && m["bot_id"] === undefined && isSaid(m) && person(m["user"]);
  let last: { at: number; root: string; threaded: boolean } | undefined;
  const see = (m: Json, root: string, threaded: boolean) => {
    const at = Number(m["ts"]);
    if (said(m) && (last === undefined || at > last.at)) last = { at, root, threaded };
  };
  for (const m of msgs) see(m, String(m["ts"]), false);
  const threads = msgs.filter((m) => m["latest_reply"] !== undefined).sort((a, b) => Number(b["latest_reply"]) - Number(a["latest_reply"]));
  for (const t of threads) {
    if (last !== undefined && Number(t["latest_reply"]) <= last.at) break;
    const root = String(t["ts"]);
    for (const r of await replies(root)) if (String(r["ts"]) !== root) see(r, root, true);
  }
  return last;
}

/** The search token an event carries: a mention has it at the top, a DM to an app with Agents on has it under assistant_thread. */
export function actionTokenOf(e: Json): string | undefined {
  const nested = isRecord(e["assistant_thread"]) ? e["assistant_thread"]["action_token"] : undefined;
  return [e["action_token"], nested].find((t): t is string => typeof t === "string" && t !== "");
}

/**
 * Slack over Socket Mode (a WebSocket the app opens, so no public URL): the owner's DMs become slack.message events, and a
 * mention of the bot in a channel by anyone becomes a slack.mention (a guest question). What a thread sends goes back to
 * the DM or into the Slack thread of the mention.
 */
export type SlackSearchOptions = { channel?: string; after?: number; before?: number; limit?: number };

/** The words in a message's blocks (text, image alt text), for a post whose own text is empty. */
export function blockText(blocks: unknown): string {
  if (Array.isArray(blocks)) return blocks.map(blockText).filter((t) => t.length > 0).join("\n");
  if (!isRecord(blocks)) return "";
  return Object.entries(blocks).map(([k, v]) => ((k === "text" || k === "alt_text") && typeof v === "string" ? v : typeof v === "object" ? blockText(v) : "")).filter((t) => t.length > 0).join("\n");
}

/** An image someone posted, with its bytes (base64). */
export type SlackImage = { name: string; data: string; mimeType: string };

/** A member's profile with their photo's bytes (base64). */
export type SlackProfile = { user: { id: string; name?: string; realName?: string; title?: string; photoUrl: string }; photo: { data: string; mimeType: string } };

export function createSlack(options: SlackOptions): { iface: Interface; profile(who: string): Promise<SlackProfile>; image(file: string, channel?: string): Promise<SlackImage>; start(submit: Submit): Promise<void>; stop(): void; useAppToken(token: string): void; read(permalink: string, query?: string): Promise<unknown>; reply(permalink: string, text: string): Promise<{ posted: string }>; search(query: string, opts?: SlackSearchOptions): Promise<unknown[]>; openCodeChannel(request: CodeChannelRequest): Promise<{ channel: string }> } {
  /** Set at start: opening a code channel hands its first work to a new thread as an event. */
  let submitted: Submit | undefined;
  /** Per channel, whether it is a code channel (fixed at creation, so asked once). */
  const codeChannels = new Map<string, boolean>();
  /** Per code channel: the Slack thread the last message was in; the answer goes there, or to the channel itself (Slack's convention). */
  const codeReply = (options.keep ?? keepNothing)<string | null>("slack-code-reply");
  let appToken = options.appToken;
  const call = async (method: string, body: Json, token = options.botToken): Promise<Json> => {
    const encoded = slackBody(body);
    const res = await steadyFetch(`${API}/${method}`, { method: "POST", headers: { Authorization: `Bearer ${token}`, ...encoded.headers }, body: encoded.body });
    if (res.status === 429) {
      await new Promise((r) => setTimeout(r, Number(res.headers.get("retry-after") ?? 1) * 1000));
      return call(method, body, token);
    }
    const json = (await res.json()) as Json;
    if (json["ok"] !== true) {
      // missing_scope carries which scope was needed and which the token holds: without them the log cannot tell a missing reinstall from a scope added in the wrong place.
      const scopes = json["error"] === "missing_scope" ? ` (needed ${String(json["needed"] ?? "?")}; token has ${String(json["provided"] ?? "?")})` : "";
      // invalid_blocks says which field is wrong only here.
      const meta = isRecord(json["response_metadata"]) && Array.isArray(json["response_metadata"]["messages"]) ? ` (${json["response_metadata"]["messages"].map(String).join("; ").slice(0, 1000)})` : "";
      throw new Error(`slack ${method}: ${String(json["error"] ?? res.status)}${scopes}${meta}`);
    }
    return json;
  };
  /** Slack's three-step upload (needs files:write): ask for a URL, send the bytes there, then share the file with its comment. */
  const uploadFile = async (file: SlackFile, where: { channel: string; thread_ts: string | undefined }, comment: string): Promise<void> => {
    const ticket = await call("files.getUploadURLExternal", { filename: file.name, length: file.data.byteLength });
    const sent = await steadyFetch(String(ticket["upload_url"]), { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file.data }, AbortSignal.timeout(FILE_TIMEOUT_MS));
    if (!sent.ok) throw new Error(`slack file upload: HTTP ${sent.status}`);
    await call("files.completeUploadExternal", {
      files: [{ id: String(ticket["file_id"]), title: file.name }], channel_id: where.channel, username: SLACK_BOT_NAME,
      ...(where.thread_ts === undefined ? {} : { thread_ts: where.thread_ts }),
      ...(comment.trim() === "" ? {} : { initial_comment: comment.replace(/​/g, "").slice(0, MAX_LEN) }),
    });
  };
  let botId: string | undefined;
  let botAppId: string | undefined;
  /** The app a bot user belongs to (bots.info takes query args, not JSON). Needs users:read; without it, undefined. */
  const appOfBot = async (bot: string): Promise<string | undefined> => {
    try {
      const res = await fetch(`${API}/bots.info?bot=${encodeURIComponent(bot)}`, { headers: { Authorization: `Bearer ${options.botToken}` } });
      const j = (await res.json()) as Json;
      return isRecord(j["bot"]) && typeof j["bot"]["app_id"] === "string" ? j["bot"]["app_id"] : undefined;
    } catch {
      return undefined;
    }
  };
  let socket: WebSocket | undefined;
  let stopped = false;
  const keep = options.keep ?? keepNothing;
  /** Per DM channel, the owner's last free-text question: their next DM answers it while fresh. */
  const asking = keep<{ id: string; at: number }>("slack-asking");
  /**
   * The owner's latest action_token (it rides on their DM and mention events). Slack's Real-time Search API takes a bot
   * token only with one, and searches as that user: public channels the bot is not in become readable. A credential to search
   * as the owner, so it goes to the keyring with the other tokens, not to the state database (which is backed up); a restart
   * keeps it, and it is read at each search because the process before a handover may have stored a newer one.
   */
  const memory = new Map<string, string>();
  const secrets = options.secrets ?? { get: async (name: string) => memory.get(name), set: async (name: string, value: string) => void memory.set(name, value) };
  const names = new Map<string, string>();
  const nameOf = async (user: string): Promise<string> => {
    const known = names.get(user);
    if (known !== undefined) return known;
    const info = await call("users.info", { user }).catch(() => undefined);
    const u = isRecord(info?.["user"]) ? info["user"] : {};
    const profile = isRecord(u["profile"]) ? u["profile"] : {};
    const name = String(profile["display_name"] || profile["real_name"] || u["name"] || user);
    names.set(user, name);
    return name;
  };

  /** The one member a name means: an exact name wins over a part of one; several left are named in the error, never guessed. */
  const userNamed = async (who: string): Promise<Json> => {
    const wanted = who.trim().replace(/^@/, "").toLowerCase();
    if (wanted === "") throw new Error("whose photo? give a name or a user id");
    const namesOf = (u: Json): string[] => {
      const p = isRecord(u["profile"]) ? u["profile"] : {};
      return [p["display_name"], p["real_name"], u["name"]].filter((n): n is string => typeof n === "string" && n !== "");
    };
    const members: Json[] = [];
    for (let cursor = ""; ; ) {
      const page = await call("users.list", { limit: 200, ...(cursor === "" ? {} : { cursor }) });
      members.push(...(Array.isArray(page["members"]) ? page["members"] : []).filter(isRecord).filter((u) => u["deleted"] !== true));
      cursor = isRecord(page["response_metadata"]) ? String(page["response_metadata"]["next_cursor"] ?? "") : "";
      if (cursor === "") break;
    }
    const exact = members.filter((u) => namesOf(u).some((n) => n.toLowerCase() === wanted));
    const found = exact.length > 0 ? exact : members.filter((u) => namesOf(u).some((n) => n.toLowerCase().includes(wanted)));
    const [only] = found;
    if (only === undefined) throw new Error(`no Slack member named ${who}`);
    if (found.length > 1) throw new Error(`${found.length} members match ${who}; call again with an id: ${found.slice(0, 10).map((u) => `${namesOf(u).join(" / ")} (${String(u["id"])})`).join(", ")}`);
    return only;
  };

  /** DM messages still wearing the "seen" 👀, per channel: it comes off once the answer is written. */
  const seen = keep<string[]>("slack-seen");
  /** Channel questions wearing the pickup 👀, by guest address: each becomes ✅ when the answer is posted there. */
  const picked = keep<string[]>("slack-picked");
  /** Mentions taken, by channel:ts: one answer each, whether it came live, by Slack's retry or by a catch-up. */
  const heard = keep<number>("slack-heard");
  /**
   * Takes a message, unless it was already taken (by this process or the one before the restart). It counts as taken only once
   * keep() has it on disk: cut off before that, Slack hands it over again and it must not look taken.
   */
  const take = (channel: string, ts: string, keepIt: () => void): void => {
    const key = `${channel}:${ts}`;
    if (heard.has(key)) return;
    // The next process has read what waits and would not see this: unacknowledged, Slack hands it to that one.
    if (stopped) throw new Error("stopped before it was kept");
    keepIt();
    const now = Date.now();
    heard.set(key, now);
    heard.prune((at) => now - at > 2 * CATCHUP_MS);
  };
  /** What an event made of a Slack message or press is called. A ts is unique in its channel; its "." is left out (EventInput.id). */
  const idOf = (channel: string, ts: string) => `slack:${channel}:${ts.replace(".", "")}`;
  /** Per DM channel: the thread the owner's last message is in (or starts, when it was top-level), where the answers go. */
  const dmThread = keep<string | null>("slack-dm-thread");
  /** The Slack thread an answer goes to (null: the channel itself); for a channel not yet known it is read back from the channel. */
  const replyThread = async (kind: "dm" | "code", channel: string): Promise<string | undefined> => {
    const known = kind === "dm" ? dmThread : codeReply;
    if (known.has(channel)) return known.get(channel) ?? undefined;
    try {
      const messages = async (method: string, body: Json) => {
        const r = await call(method, { channel, ...body });
        return (Array.isArray(r["messages"]) ? r["messages"] : []).filter(isRecord);
      };
      const last = await lastTalk(await messages("conversations.history", { limit: 100 }), (ts) => messages("conversations.replies", { ts, limit: 1000 }), (u) => (kind === "dm" ? u === options.ownerId : u !== botId));
      // As when the message comes in live: a DM always answers in a thread, a code channel only when the message was in one.
      // A message that came in meanwhile knows better.
      if (!known.has(channel)) known.set(channel, kind === "dm" || last?.threaded === true ? (last?.root ?? null) : null);
    } catch (e) {
      options.log(`slack: reply thread not found: ${e instanceof Error ? e.message : String(e)}`);
    }
    return known.get(channel) ?? undefined;
  };
  /**
   * The progress tool's steps in the owner's DM: an ordinary message, updated in place. Slack's own loading line
   * (assistant.threads.setStatus) shifted the thread each time it came and went, and its streaming API brings one too.
   */
  const stepText = (text: string) => htmlToSlack(text).replace(/\u200b/g, "").slice(0, MAX_LEN);
  const steps = new StepMessages(keep<StepMessage>("slack-steps"), {
    async post(channel, text) {
      const thread = await replyThread("dm", channel);
      const sent = await call("chat.postMessage", { channel, thread_ts: thread, username: SLACK_BOT_NAME, text: stepText(text), unfurl_links: false, unfurl_media: false });
      return { channel, thread: thread ?? null, ts: String(sent["ts"]), at: Date.now() };
    },
    update: (m, text) => call("chat.update", { channel: m.channel, ts: m.ts, text: stepText(text), parse: "none" }),
    remove: (m) => call("chat.delete", { channel: m.channel, ts: m.ts }),
    log: (message) => options.log(`slack: ${message}`),
  });
  const iface: Interface = {
    name: SLACK,
    addressedOnly: true,
    resources: {
      draft: {
        policy: "mux",
        // Only the owner's DM shows steps: in a channel everyone would get them.
        render(address, holdings) {
          const channel = typeof address === "string" ? /^dm:([^:]+)$/.exec(address)?.[1] : undefined;
          if (channel !== undefined) steps.render(channel, holdings);
        },
      },
    },
    describe: "Slack: 사용자와의 DM(텔레그램·디스코드와 별개인 메인 대화)과, 채널에서 누군가 봇을 멘션한 질문(손님 스레드, 읽기만)",
    addressOf(event) {
      return isRecord(event.payload) ? addressOf(event.payload) : undefined;
    },
    // The thread stops composing when its answer went out or its turn ended: the 👀 that stood for "working on it" comes off.
    composing(state, address) {
      // A code channel is one session, and its own status line says the bot is at work (its turn starts composing by itself).
      const code = typeof address === "string" ? /^code:([^:]+)$/.exec(address)?.[1] : undefined;
      if (code !== undefined) {
        void call("agents.sessions.setStatus", { channel_id: code, status: state === "start" ? "processing" : "active", username: SLACK_BOT_NAME })
          .catch((e: unknown) => options.log(`slack: code channel status not set: ${e instanceof Error ? e.message : String(e)}`));
        return;
      }
      if (state !== "stop" || typeof address !== "string") return;
      const m = /^dm:([^:]+)$/.exec(address);
      const channel = m?.[1];
      const pending = channel === undefined ? undefined : seen.get(channel);
      if (channel === undefined || pending === undefined) return;
      seen.delete(channel);
      for (const ts of pending) void call("reactions.remove", { channel, timestamp: ts, name: "eyes" }).catch(() => {});
    },
    async deliver(event, ctx) {
      const address = typeof ctx.address === "string" ? ctx.address : undefined;
      const m = address === undefined ? null : /^(dm|guest|code):([^:]+)(?::(.+))?$/.exec(address);
      if (m === null) throw new Error(`slack: bad address ${String(ctx.address)}`);
      // A code channel is read by a whole channel too, so it keeps every guest limit; only where the answer lands differs.
      const guest = m[1] !== "dm";
      const channel = m[2] as string;
      const where = { channel, thread_ts: m[1] === "guest" ? m[3] : await replyThread(m[1] === "code" ? "code" : "dm", channel) };
      const p = event.payload;
      if (event.type === "reaction") {
        const ts = isRecord(p) ? p["messageId"] : undefined;
        const name = isRecord(p) && typeof p["emoji"] === "string" ? REACTIONS[p["emoji"]] : undefined;
        if (typeof ts !== "string" || name === undefined) {
          // The main session's quick reaction is a courtesy nobody waits on. The agent's own may be its whole answer, so it must
          // hear that nothing was shown (the throw reaches its react call).
          if (isRecord(p) && p["front"] === true) return { where: "slack: reaction skipped (no message ts or no Slack name for the emoji)" };
          throw new Error(typeof ts !== "string" ? "slack: the reaction names no message ts (use payload.messageId of a Slack message)" : `slack: no Slack name for this emoji; use one of ${Object.keys(REACTIONS).join(" ")}`);
        }
        // already_reacted: the reaction stands, which is all that was asked. Any other refusal goes back to the agent.
        await call("reactions.add", { channel, timestamp: ts, name }).catch((e: unknown) => { if (!(e instanceof Error && e.message.endsWith(": already_reacted"))) throw e; });
        // In a channel the reaction may be the whole answer: the 👀 gives way to it, and an answer in words still brings its ✅.
        // In the owner's DM a quick 👌 comes before the work, so there the 👀 stays until composing stops.
        if (guest && name !== "eyes") await call("reactions.remove", { channel, timestamp: ts, name: "eyes" }).catch(() => {});
        return { where: `slack ${channel}` };
      }
      let text = typeof p === "string" ? p : isRecord(p) && typeof p["text"] === "string" ? p["text"] : JSON.stringify(p);
      let file = event.type === "file" && isRecord(p) ? slackFile(p) : undefined;
      if (file !== undefined) text = file.caption;
      const request = isRecord(p) && isRecord(p["request"]) && typeof p["request"]["id"] === "string" ? p["request"] : undefined;
      const opts = request && Array.isArray(request["options"]) ? request["options"].map(String) : [];
      const button = isRecord(p) && isRecord(p["button"]) && typeof p["button"]["url"] === "string" && /^https?:\/\//.test(p["button"]["url"]) ? p["button"] : undefined;
      let body = htmlToSlack(text);
      // The owner's DM gets Block Kit buttons (a pick comes back as block_actions); a guest's channel thread keeps plain text.
      const buttons = guest ? undefined : slackButtons(request !== undefined && opts.length > 0 ? { id: String(request["id"]), options: opts } : undefined, button === undefined ? undefined : { text: String(button["text"] ?? "열기"), url: String(button["url"]) });
      if (guest && button !== undefined) body += `\n<${button["url"] as string}|${String(button["text"] ?? "열기").replace(/[|>]/g, "")}>`;
      if (guest && opts.length > 0) body += `\n${opts.map((o, i) => `${i + 1}) ${o}`).join("\n")}`;
      // Read by the whole channel: a credential never lands there, whatever the answer says.
      let blocks = isRecord(p) && Array.isArray(p["blocks"]) ? p["blocks"].filter(isRecord) : undefined;
      if (guest) {
        const leak = publicLeak([body, file?.content, blocks && JSON.stringify(blocks)].filter((t) => t !== undefined).join("\n"), []);
        if (leak !== undefined) {
          options.log(`slack: guest answer in ${channel} held back (${leak})`);
          body = "답에 공개하면 안 되는 정보가 섞여서 보내지 않았어.";
          file = undefined;
          blocks = undefined;
        }
      }
      // The steps give way to this message (the front's quick answer is not the thread's own). While the user is likely still
      // looking it takes their place, so nothing shifts; later it is posted anew, because an update notifies nobody.
      let shownSteps = guest || event.threadId === undefined || (isRecord(p) && p["front"] === true) ? undefined : await steps.take(event.threadId);
      if (shownSteps !== undefined && (blocks !== undefined || file !== undefined || shownSteps.channel !== channel || shownSteps.thread !== (where.thread_ts ?? null) || Date.now() - shownSteps.at > WATCHING_MS)) {
        await steps.remove(shownSteps);
        shownSteps = undefined;
      }
      const post = async (message: Json) => {
        const into = shownSteps;
        shownSteps = undefined;
        if (into !== undefined) {
          try {
            await call("chat.update", { channel, ts: into.ts, parse: "none", ...message });
            return;
          } catch (e) {
            options.log(`slack: answer not put in the steps' place, posted anew: ${e instanceof Error ? e.message : String(e)}`);
            await steps.remove(into);
          }
        }
        await call("chat.postMessage", { ...where, username: SLACK_BOT_NAME, ...message, unfurl_links: false, unfurl_media: false });
      };
      // The agent's own Block Kit message: the text is only its notification and fallback. A block Slack refuses throws, so the agent fixes it.
      if (blocks !== undefined) {
        await call("chat.postMessage", { ...where, username: SLACK_BOT_NAME, text: body.slice(0, MAX_LEN), blocks, unfurl_links: false, unfurl_media: false });
        body = "";
      }
      if (file !== undefined) {
        try {
          await uploadFile(file, where, body);
          body = "";
        } catch (e) {
          // Only a token without files:write falls back to words (an inline text file still shows); any other failure is the delivery's.
          if (!(e instanceof Error && e.message.includes("missing_scope"))) throw e;
          options.log(`slack: file not uploaded: ${e.message}`);
          const inline = file.content === undefined ? "" : `\n\`\`\`${file.content.slice(0, MAX_LEN * 2)}\`\`\``;
          body = `${body}${inline}\n(파일 올리기 권한이 없어서 ${file.name}은 붙이지 못했어요)`.trim();
        }
      }
      const parts = chunks(body);
      const last = parts.at(-1) ?? "";
      // The buttons ride on the last part, its text in a section block (max 3000); a longer last part gets a buttons-only message after it.
      const withBlocks = buttons !== undefined && last.length <= SECTION_MAX;
      for (const part of withBlocks ? parts.slice(0, -1) : parts) {
        const rich = slackRichText(part);
        await post({ text: part.replace(/​/g, ""), ...(rich === undefined ? {} : { blocks: [rich] }) });
      }
      if (buttons !== undefined) {
        const shown = withBlocks ? last : "⬇️";
        const rich = slackRichText(shown);
        const head = shown.trim() === "" ? [] : [rich ?? { type: "section", text: { type: "mrkdwn", text: shown } }];
        await post({ text: shown.replace(/​/g, ""), blocks: [...head, buttons] });
      }
      if (shownSteps !== undefined) await steps.remove(shownSteps);
      if (request !== undefined && opts.length === 0 && !guest) asking.set(channel, { id: request["id"] as string, at: Date.now() });
      // A channel question's 👀 ("picked up") turns into ✅ ("answered") once the answer is in its thread.
      if (guest && address !== undefined) {
        for (const ts of picked.get(address) ?? []) void seenToDone(call, channel, ts);
        picked.delete(address);
      }
      return { where: m[1] === "code" ? `slack code channel ${channel}` : guest ? `slack thread ${channel} ${m[3]}` :`slack DM ${channel}` };
    },
  };

  type TalkLine = { ts: string; from: string; text: string; self?: true };
  /** A Slack thread as it stands (all of it, up to THREAD_MAX), or a channel's own latest messages; oldest first. Needs channels:history; without it, none. */
  const readTalk = async (channel: string, root?: string): Promise<TalkLine[]> => {
    let msgs: Json[] = [];
    try {
      if (root === undefined) {
        const h = await call("conversations.history", { channel, limit: CHANNEL_CONTEXT });
        msgs = (Array.isArray(h["messages"]) ? h["messages"] : []).filter(isRecord).reverse();
      } else {
        // Slack gives a thread oldest first: the latest messages are on its last page.
        for (let cursor = ""; ; ) {
          const page = await call("conversations.replies", { channel, ts: root, limit: 200, ...(cursor === "" ? {} : { cursor }) });
          msgs.push(...(Array.isArray(page["messages"]) ? page["messages"] : []).filter(isRecord));
          if (msgs.length > THREAD_MAX) msgs = [msgs[0] as Json, ...msgs.slice(1 - THREAD_MAX)];
          cursor = isRecord(page["response_metadata"]) ? String(page["response_metadata"]["next_cursor"] ?? "") : "";
          if (cursor === "") break;
        }
      }
    } catch (e) {
      options.log(`slack: talk in ${channel} not read: ${e instanceof Error ? e.message : String(e)}`);
      return [];
    }
    const out: TalkLine[] = [];
    for (const m of msgs) {
      const mine = m["user"] === botId || (botAppId !== undefined && m["app_id"] === botAppId);
      const from = mine ? SLACK_BOT_NAME : typeof m["user"] === "string" ? await nameOf(m["user"]) : String((isRecord(m["bot_profile"]) && m["bot_profile"]["name"]) || m["username"] || "bot");
      out.push({ ts: String(m["ts"]), from, text: slackSaid(m, botId, 1500), ...(mine ? { self: true } : {}) });
    }
    return out;
  };
  const asContext = (lines: TalkLine[]) => (lines.length === 0 ? {} : { threadContext: lines.map(({ from, text }) => ({ from, text })) });

  /** The address of the guest thread that answers in a Slack thread. */
  const guestAddress = (channel: string, root: string) => `guest:${channel}:${root}`;

  /**
   * A talk that went quiet, read whole: the one event that answers it, or undefined when nothing in it is for the bot. text is
   * the message to answer; threadContext is all of the talk, what the bot has not read yet marked new.
   */
  const readQuiet = async (talk: Talk): Promise<Json | undefined> => {
    const { channel, root } = talk;
    const lastSaid = talk.said.at(-1);
    if (lastSaid === undefined) return undefined;
    const about = async (said: Said, lines: TalkLine[]): Promise<Json> => {
      const fresh = new Set(talk.said.map((s) => s.ts));
      return {
        channel, messageId: said.ts, asker: await nameOf(said.user), ...(said.user === options.ownerId ? { askerIsOwner: true } : {}),
        text: lines.find((l) => l.ts === said.ts)?.text ?? said.text, guest: true, oneShot: true, public: true,
        ...(lines.length > 1 ? { threadContext: lines.map(({ ts, from, text }) => ({ from, text, ...(fresh.has(ts) ? { new: true, messageId: ts } : {}) })) } : {}),
      };
    };
    const asLines = async (): Promise<TalkLine[]> => {
      const out: TalkLine[] = [];
      for (const s of talk.said) out.push({ ts: s.ts, from: await nameOf(s.user), text: s.text });
      return out;
    };
    if (talk.code === true) {
      // Its lasting thread already knows the earlier talk; one that starts now, or a Slack thread in it, is read back.
      const known = lastSaid.threadTs === undefined && options.openThread?.(`code:${channel}`) !== undefined;
      const read = known ? [] : await readTalk(channel, lastSaid.threadTs);
      const payload = { ...(await about(lastSaid, read.length > 0 ? read : await asLines())), codeChannel: true };
      codeReply.set(channel, lastSaid.threadTs ?? null);
      return payload;
    }
    const read = await readTalk(channel, root);
    const lines = read.length > 0 ? read : await asLines();
    // A message deleted while the talk went on asks nothing any more.
    const said = talk.said.filter((s) => read.length === 0 || Number(s.ts) < Number(read[0]?.ts) || read.some((l) => l.ts === s.ts));
    const mentioned = said.filter((s) => s.mention === true).at(-1);
    if (mentioned !== undefined) return { ...(await about(mentioned, lines)), threadTs: root ?? mentioned.ts };
    const ownPost = root !== undefined && lines[0]?.self === true;
    // People's own thread, which the bot never spoke in.
    if (!lounge.has(channel) && !lines.some((l) => l.self)) return undefined;
    const last = said.at(-1);
    if (last === undefined || options.addressed === undefined) return undefined;
    // Nobody mentioned the bot: it answers only what the judge reads as said to it (people may be talking among themselves).
    let at: string | undefined;
    try {
      const judged = await options.addressed(lines.map((l) => ({ from: l.from, text: l.text, ...(l.self ? { self: true } : {}), ...(said.some((s) => s.ts === l.ts) ? { fresh: true } : {}) })), SLACK_BOT_NAME);
      at = judged === undefined ? undefined : lines[judged]?.ts;
    } catch (e) {
      options.log(`slack: addressee judge failed: ${e instanceof Error ? e.message : String(e)}`);
      // Under the bot's own post a reply is most likely meant for it.
      if (ownPost) at = last.ts;
    }
    const target = said.find((s) => s.ts === at);
    if (target === undefined) return undefined;
    return { ...(await about(target, lines)), threadTs: root ?? target.ts, ...(ownPost ? { replyToBot: true } : { addressed: true }) };
  };
  const unread = keep<Talk>("slack-talks");
  const talks = new QuietTalks<Json>(unread, {
    read: readQuiet,
    answer(payload, last) {
      const { channel, messageId, threadTs } = payload as { channel: string; messageId: string; threadTs?: string };
      // Called by the last message it has read: the same talk read again after a crash is the same event, whichever message is answered.
      submitted?.(SLACK, { id: idOf(channel, last.ts), type: "slack.mention", payload });
      // A code channel's own answers wear no 👀 (its status line says the bot is at work).
      if (payload["codeChannel"] !== true) {
        // A mention got its 👀 when it came.
        if (payload["addressed"] === true || payload["replyToBot"] === true) ack(channel, messageId, threadTs);
        if (lounge.has(channel)) chatter.delete(channel);
      }
    },
    busy: (talk) => talk.code !== true && talk.root !== undefined && options.openThread?.(guestAddress(talk.channel, talk.root)) !== undefined,
    log: (message) => options.log(`slack: ${message}`),
    ...(options.quiet === undefined ? {} : { quiet: options.quiet }),
  });
  /** A person's message in a channel joins the unread ones of its talk. In the lounge the channel's top-level talk is one talk. */
  const hear = (channel: string, said: Said, code = false) => {
    const root = code ? undefined : (said.threadTs ?? (lounge.has(channel) ? undefined : said.ts));
    talks.hear(code ? `code:${channel}` : `${channel}:${root ?? ""}`, { channel, ...(root === undefined ? {} : { root }), ...(code ? { code: true } : {}) }, said);
  };

  const lounge = new Set(options.lounge ?? []);
  /** Per lounge channel: chatter since the last cron run (read by that run, never a trigger on its own). */
  const chatter = keep<{ from: string; bot: boolean; text: string; ts: string; threadTs?: string }[]>("slack-chatter");

  /** A lounge message, from a person or another bot: kept for the cron run; a person's is also read once its talk goes quiet. */
  const onLounge = async (e: Json, channel: string) => {
    if (e["type"] !== "message" || (!isSaid(e) && e["subtype"] !== "bot_message")) return;
    const text = slackSaid(e, botId, 1500);
    if (e["user"] === botId || (botAppId !== undefined && e["app_id"] === botAppId)) return;
    // A mention of this bot arrives as app_mention too and is answered there.
    if (text.trim() === "" || (botId !== undefined && String(e["text"] ?? "").includes(`<@${botId}>`))) return;
    const bot = e["bot_id"] !== undefined;
    const from = typeof e["user"] === "string" ? await nameOf(e["user"]) : String((isRecord(e["bot_profile"]) && e["bot_profile"]["name"]) || e["username"] || "bot");
    const ts = String(e["ts"]);
    const threadTs = typeof e["thread_ts"] === "string" ? { threadTs: e["thread_ts"] } : {};
    chatter.set(channel, [...(chatter.get(channel) ?? []).filter((c) => c.ts !== ts), { from, bot, text, ts, ...threadTs }].slice(-CHANNEL_CONTEXT));
    // Only people are answered: two bots must not ping-pong.
    const { user } = e;
    if (!bot && typeof user === "string") take(channel, ts, () => hear(channel, { ts, ...threadTs, user, text }));
  };

  /** The Seoul day the cron last ran: two ticks, or a restart, can land in the same minute. */
  const cronRan = keep<string>("slack-lounge-cron");
  /** The lounge cron (see loungeCron): once a weekday at a fixed minute, one guest turn per lounge channel at most. */
  const loungeTick = (submit: Submit) => {
    const now = Date.now();
    const run = loungeCron(now);
    const day = seoulClock(now).day;
    if (run === undefined || cronRan.get("day") === day) return;
    cronRan.set("day", day);
    for (const channel of lounge) {
      const msgs = chatter.get(channel) ?? [];
      const context = msgs.map(({ from: f, text: t }) => ({ from: f, text: t }));
      const last = msgs.at(-1);
      chatter.delete(channel);
      if (run === "news") {
        if (options.loungeNews !== true) continue;
        submit(SLACK, { type: "slack.mention", payload: { channel, asker: "rhobot", text: "주간 라운지 들를 차례다.", guest: true, oneShot: true, public: true, loungeNews: true } });
      } else if (last !== undefined) {
        submit(SLACK, { type: "slack.mention", payload: { channel, threadTs: last.threadTs ?? last.ts, messageId: last.ts, asker: last.from, ...(last.bot ? { askerIsBot: true } : {}), text: last.text, guest: true, oneShot: true, public: true, chatter: true, ...(context.length > 1 ? { threadContext: context.slice(0, -1) } : {}) } });
      }
    }
  };

  /**
   * Slack has no typing indicator for bots: an 👀 at once, on every message the bot will answer (a DM, a mention, a reply in
   * its thread), tells the asker it landed while the answer is written; without it a channel mention looks ignored.
   */
  const ack = (channel: string, ts: string, threadTs?: string) => {
    void call("reactions.add", { channel, timestamp: ts, name: "eyes" }).catch(() => {});
    if (threadTs === undefined) return;
    const address = guestAddress(channel, threadTs);
    picked.set(address, [...(picked.get(address) ?? []), ts].slice(-10));
  };

  const inCodeChannel = async (channel: string): Promise<boolean> => {
    const known = codeChannels.get(channel);
    if (known !== undefined) return known;
    try {
      const code = isCodeChannel(await call("conversations.info", { channel }));
      codeChannels.set(channel, code);
      return code;
    } catch (e) {
      // Without groups:read a private channel cannot be told apart: it stays an ordinary channel until the token changes. Other failures are asked again.
      const message = e instanceof Error ? e.message : String(e);
      if (message.includes("missing_scope")) codeChannels.set(channel, false);
      options.log(`slack: channel ${channel} not checked for a code channel: ${message}`);
      return false;
    }
  };

  const onEvent = async (submit: Submit, e: Json) => {
    if (typeof e["channel"] === "string" && lounge.has(e["channel"]) && e["type"] === "message") {
      await onLounge(e, e["channel"]);
      return;
    }
    if (e["bot_id"] !== undefined || e["user"] === botId || typeof e["user"] !== "string" || typeof e["channel"] !== "string") return;
    const user = e["user"];
    const channel = e["channel"];
    const ts = String(e["ts"]);
    const token = user === options.ownerId ? actionTokenOf(e) : undefined;
    if (token !== undefined) void secrets.set(SEARCH_TOKEN, token).catch((err: unknown) => options.log(`slack: search token not stored: ${err instanceof Error ? err.message : String(err)}`));
    const text = slackSaid(e, botId);
    const inThread: { threadTs?: string } = typeof e["thread_ts"] === "string" ? { threadTs: e["thread_ts"] } : {};
    // In a code channel every message is the session's, mention or not. A mention arrives twice (app_mention and message); take() keeps one.
    if ((e["type"] === "app_mention" || (e["type"] === "message" && e["channel_type"] !== "im" && isSaid(e))) && (await inCodeChannel(channel))) {
      if (text.trim() !== "") take(channel, ts, () => hear(channel, { ts, ...inThread, user, text }, true));
      return;
    }
    // A reply in a thread without a mention may be said to the bot (its own post, or a thread it answered in): read once the
    // talk goes quiet. A mention arrives as app_mention too and is taken there.
    if (e["type"] === "message" && e["channel_type"] !== "im" && isSaid(e) && typeof e["thread_ts"] === "string" && text.trim() !== "" && !(botId !== undefined && String(e["text"] ?? "").includes(`<@${botId}>`))) {
      take(channel, ts, () => hear(channel, { ts, ...inThread, user, text }));
      return;
    }
    if (e["type"] === "app_mention") {
      take(channel, ts, () => {
        hear(channel, { ts, ...inThread, user, text, mention: true });
        ack(channel, ts, inThread.threadTs ?? ts);
      });
      return;
    }
    // A DM: only the owner's is a conversation; anyone else is told to mention the bot in a channel instead.
    if (e["type"] !== "message" || e["channel_type"] !== "im" || !isSaid(e)) return;
    if (user !== options.ownerId) {
      options.log(`slack: DM from ${user} (not the owner${options.ownerId === undefined ? "; slack-owner-id is not set" : ""})`);
      void call("chat.postMessage", { channel, text: "DM은 주인만 쓸 수 있어. 채널에서 나를 멘션해 물어봐 줘." }).catch(() => {});
      return;
    }
    take(channel, ts, () => onOwnerDm(submit, e, { channel, ts, user, text }));
  };

  const onOwnerDm = (submit: Submit, e: Json, { channel, ts, user, text }: { channel: string; ts: string; user: string; text: string }): void => {
    // An AI-app DM (Agents & AI Apps on) holds the talk in a thread of its Chat tab: the answer goes there, or it lands in History.
    if (typeof e["thread_ts"] === "string") {
      if (dmThread.get(channel) !== e["thread_ts"]) options.log(`slack: DM talk moved to thread ${e["thread_ts"]}`);
      dmThread.set(channel, e["thread_ts"]);
    }
    // The owner wants talk in threads: a top-level DM opens a thread under itself, and the answer goes there.
    else dmThread.set(channel, ts);
    const lag = Date.now() - Number(ts) * 1000;
    if (lag > 3_000) options.log(`slack: DM arrived ${Math.round(lag / 1000)}s after it was sent`);
    const id = idOf(channel, ts);
    const asked = asking.get(channel);
    const answers = asked !== undefined && text !== "" && Date.now() - asked.at < INPUT_TTL_MS;
    if (!answers || submit(SLACK, { id, type: "user.input", payload: { requestId: asked.id, text } }) === false) {
      submit(SLACK, { id, type: "slack.message", payload: { channel, userId: user, messageId: ts, text } });
    }
    if (answers) asking.delete(channel);
    ack(channel, ts);
    seen.set(channel, [...(seen.get(channel) ?? []), ts]);
  };

  /**
   * A mention sent while no socket was open (a restart, a reconnect) reaches the bot only by Slack's retry about a minute
   * later. On each connect the public channels the bot is in are read back CATCHUP_MS for mentions nobody answered; they go
   * through onEvent as app_mention, and take() keeps the later retry from being answered again.
   */
  const catchUp = async (submit: Submit) => {
    if (botId === undefined) return;
    const me = botId;
    const oldest = String((Date.now() - CATCHUP_MS) / 1000);
    const list = await call("users.conversations", { types: "public_channel", exclude_archived: true, limit: 200 });
    let found = 0;
    for (const c of (Array.isArray(list["channels"]) ? list["channels"] : []).filter(isRecord)) {
      const channel = String(c["id"]);
      const h = await call("conversations.history", { channel, oldest, limit: 100 }).catch(() => undefined);
      const top = (Array.isArray(h?.["messages"]) ? h["messages"] : []).filter(isRecord);
      const threads = new Map<string, Json[]>();
      for (const m of top) {
        if (m["latest_reply"] === undefined) continue;
        const r = await call("conversations.replies", { channel, ts: String(m["ts"]), limit: 100 }).catch(() => undefined);
        threads.set(String(m["ts"]), (Array.isArray(r?.["messages"]) ? r["messages"] : []).filter(isRecord));
      }
      const all = [...top, ...[...threads.values()].flat().filter((m) => m["thread_ts"] !== m["ts"] && Number(m["ts"]) * 1000 >= Date.now() - CATCHUP_MS)];
      const missed = missedMentions(all, (m) => threads.get(String(m["thread_ts"] ?? m["ts"])) ?? [m], me, botAppId, (ts) => heard.has(`${channel}:${ts}`));
      for (const m of missed) {
        found++;
        await onEvent(submit, { ...m, type: "app_mention", channel });
      }
    }
    if (found > 0) options.log(`slack: caught up ${found} mention(s) missed while disconnected`);
  };

  /** A press in the agent's own blocks goes on as words said where the message is: the owner's DM, or that channel thread (as a guest's). */
  const onPress = async (submit: Submit, press: NonNullable<ReturnType<typeof slackPress>>) => {
    const { user, channel, ts, text } = press;
    // By the press: the message it is on may be pressed again.
    const id = idOf(channel, `press:${press.at}`);
    const owner = user === options.ownerId;
    const root = press.threadTs ?? ts;
    if (channel.startsWith("D")) {
      if (!owner) return;
      dmThread.set(channel, root);
      submit(SLACK, { id, type: "slack.message", payload: { channel, userId: user, messageId: ts, text } });
      return;
    }
    const code = await inCodeChannel(channel);
    if (code) codeReply.set(channel, press.threadTs ?? null);
    const context = asContext(await readTalk(channel, root));
    submit(SLACK, { id, type: "slack.mention", payload: { channel, ...(code ? { codeChannel: true } : { threadTs: root, replyToBot: true }), messageId: ts, asker: await nameOf(user), ...(owner ? { askerIsOwner: true } : {}), text, guest: true, oneShot: true, public: true, ...context } });
  };

  /** A decision button in the owner's DM: answers its request, then the message shows the pick and loses its buttons (a link button needs nothing). */
  const onAction = async (submit: Submit, payload: Json) => {
    const d = slackDecision(payload);
    if (d === undefined) {
      const press = slackPress(payload);
      if (press !== undefined) await onPress(submit, press);
      return;
    }
    // The new blocks replace the old ones, so the buttons go; the section keeps the question readable.
    const shown = (note: string): void => {
      const text = `${d.text}\n${note}`.slice(0, SECTION_MAX);
      void call("chat.update", { channel: d.channel, ts: d.ts, text, blocks: [{ type: "section", text: { type: "mrkdwn", text } }] })
        .catch((e: unknown) => options.log(`slack: a pick was taken but not shown: ${e instanceof Error ? e.message : String(e)}`));
    };
    if (d.user !== options.ownerId) return;
    const taken = submit(SLACK, { id: idOf(d.channel, `press:${d.at}`), type: "user.decision", payload: { requestId: d.requestId, choice: d.choice } }) !== false;
    shown(taken ? `→ *${d.choice}*` : "→ (이미 닫힌 질문이라 반영 안 됐어)");
  };

  const connect = async (submit: Submit): Promise<void> => {
    const opened = await call("apps.connections.open", {}, appToken);
    // Events reach the app the app-level token belongs to; a bot token from another app connects fine and hears nothing.
    const socketApp = socketAppId(String(opened["url"]));
    const mismatch = appTokenMismatch(botAppId, socketApp);
    if (mismatch !== undefined) options.log(`slack: ${mismatch}`);
    const ws = new WebSocket(String(opened["url"]));
    socket = ws;
    ws.addEventListener("message", (msg) => {
      let frame: Json;
      try {
        frame = JSON.parse(String(msg.data)) as Json;
      } catch {
        return;
      }
      // Slack hands an envelope over again until it is acknowledged, so that waits until what it says is kept.
      const acknowledge = () => {
        if (typeof frame["envelope_id"] === "string") ws.send(JSON.stringify({ envelope_id: frame["envelope_id"] }));
      };
      if (frame["type"] === "hello") {
        options.log("slack: connected");
        void catchUp(submit).catch((e: unknown) => options.log(`slack: catch-up failed: ${e instanceof Error ? e.message : String(e)}`));
      }
      else if (frame["type"] === "disconnect" && !stopped) ws.close();
      else if (frame["type"] === "events_api" && isRecord(frame["payload"]) && isRecord(frame["payload"]["event"])) {
        void onEvent(submit, frame["payload"]["event"]).then(acknowledge).catch((e: unknown) => options.log(`slack: event failed: ${e instanceof Error ? e.message : String(e)}`));
      } else if (frame["type"] === "interactive" && isRecord(frame["payload"])) {
        // A press comes once, and after 3 s without an answer Slack tells the user that it failed: one whose talk takes long to read is acknowledged before.
        const slow = new Promise<void>((resolve) => void setTimeout(resolve, PRESS_ANSWER_MS).unref?.());
        const done = onAction(submit, frame["payload"]);
        void Promise.race([done, slow]).then(acknowledge).catch(() => {});
        done.catch((e: unknown) => options.log(`slack: action failed: ${e instanceof Error ? e.message : String(e)}`));
      } else acknowledge();
    });
    ws.addEventListener("close", () => {
      if (stopped) return;
      options.log("slack: socket closed, reconnecting");
      const retry = (wait: number) =>
        setTimeout(() => void connect(submit).catch((e: unknown) => {
          options.log(`slack: reconnect failed: ${e instanceof Error ? e.message : String(e)}`);
          if (!stopped) retry(Math.min(wait * 2, 300_000));
        }), wait);
      retry(3_000);
    });
  };

  /** Slack's Real-time Search as the owner (their action_token): public channels, the bot need not be in them. */
  const search = async (query: string, opts: SlackSearchOptions = {}, extra: Json = {}): Promise<unknown[]> => {
    const actionToken = await secrets.get(SEARCH_TOKEN);
    if (actionToken === undefined) throw new Error("slack search needs the owner to have DMed or mentioned the bot once (Slack hands the search token out with those events)");
    const r = await call("assistant.search.context", {
      query, action_token: actionToken, channel_types: "public_channel", content_types: "messages", include_context_messages: true, limit: opts.limit ?? 10,
      ...(opts.channel === undefined ? {} : { context_channel_id: opts.channel }),
      ...(opts.after === undefined ? {} : { after: opts.after }), ...(opts.before === undefined ? {} : { before: opts.before }),
      ...extra,
    });
    const results = isRecord(r["results"]) && Array.isArray(r["results"]["messages"]) ? r["results"]["messages"].filter(isRecord) : [];
    const line = (m: Json) => ({ user: String(m["author_name"] ?? m["user_id"] ?? "?"), ts: String(m["message_ts"] ?? m["ts"] ?? ""), text: slackToPlain(String(m["content"] || m["text"] || blockText(m["blocks"])), undefined) });
    return results.map((m) => {
      const ctx = isRecord(m["context_messages"]) ? m["context_messages"] : {};
      const around = (k: string) => (Array.isArray(ctx[k]) ? (ctx[k] as unknown[]).filter(isRecord).map(line) : []);
      return { ...line(m), channelId: String(m["channel_id"] ?? ""), channel: String(m["channel_name"] ?? m["channel_id"] ?? ""), permalink: String(m["permalink"] ?? ""), ...(m["thread_ts"] !== undefined ? { threadTs: String(m["thread_ts"]) } : {}), before: around("before"), after: around("after") };
    });
  };

  return {
    iface,
    async openCodeChannel(request) {
      const submit = submitted;
      if (submit === undefined) throw new Error("slack is not started");
      // session_id makes a retry return the same channel; the origin invites the asker and puts the channel's card under their message.
      const made = await call("agents.conversations.create", { name: request.name.slice(0, 200), session_id: `${request.channel}:${request.messageId}`, origin_channel_id: request.channel, origin_message_ts: request.messageId });
      const channel = String(made["channel_id"]);
      codeChannels.set(channel, true);
      const context = asContext(await readTalk(request.channel, request.threadTs ?? request.messageId));
      submit(SLACK, { type: "slack.mention", payload: { channel, codeChannel: true, opened: true, ...(request.asker === undefined ? {} : { asker: request.asker }), ...(request.askerIsOwner === true ? { askerIsOwner: true } : {}), text: request.name, brief: request.brief, guest: true, oneShot: true, public: true, ...context } });
      // The question is answered by the channel's card: its 👀 becomes ✅ as after an answer.
      const address = `guest:${request.channel}:${request.threadTs ?? request.messageId}`;
      for (const ts of picked.get(address) ?? []) void seenToDone(call, request.channel, ts);
      picked.delete(address);
      return { channel };
    },
    async start(submit) {
      submitted = submit;
      steps.sweep();
      const auth = await call("auth.test", {});
      botId = typeof auth["user_id"] === "string" ? auth["user_id"] : undefined;
      options.log(`slack: bot ${String(auth["user"])} in ${String(auth["team"])}${options.ownerId === undefined ? "; slack-owner-id not set, so DMs are refused" : ""}`);
      botAppId = typeof auth["bot_id"] === "string" ? await appOfBot(auth["bot_id"]) : undefined;
      // The token's granted scopes ride on every response's x-oauth-scopes header: logged with what is missing, all at once.
      await fetch(`${API}/auth.test`, { method: "POST", headers: { Authorization: `Bearer ${options.botToken}` } }).then((res) => {
        const header = res.headers.get("x-oauth-scopes") ?? "";
        const missing = missingScopes(header, lounge.size > 0);
        options.log(`slack: token scopes ${header || "(none reported)"}${missing.length > 0 ? `; missing ${missing.join(",")}` : "; nothing missing"}`);
      }, () => {});
      // Joining a public channel needs channels:join; hearing its messages needs channels:history and the message.channels event.
      for (const channel of lounge) {
        await call("conversations.join", { channel }).then(() => options.log(`slack: lounge ${channel} joined`), (e: unknown) => options.log(`slack: lounge ${channel} join failed: ${e instanceof Error ? e.message : String(e)}`));
      }
      // Kept but cut off before it counted as taken: Slack hands it over again.
      for (const { channel, said } of unread.values()) for (const { ts } of said) if (!heard.has(`${channel}:${ts}`)) heard.set(`${channel}:${ts}`, Date.now());
      talks.sweep();
      if (lounge.size > 0) setInterval(() => loungeTick(submit), 60_000).unref?.();
      await connect(submit);
    },
    stop() {
      stopped = true;
      talks.stop();
      socket?.close();
    },
    search,
    async profile(who) {
      const id = /^(?:<@)?([UW][A-Z0-9]{6,})(?:\|[^>]*)?>?$/.exec(who.trim())?.[1];
      const user = id === undefined ? await userNamed(who) : (await call("users.info", { user: id }))["user"];
      if (!isRecord(user)) throw new Error(`no Slack user ${who}`);
      const p = isRecord(user["profile"]) ? user["profile"] : {};
      const text = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);
      const photoUrl = [p["image_512"], p["image_192"], p["image_72"]].map(text).find((u) => u !== undefined);
      if (photoUrl === undefined) throw new Error(`Slack gave no photo for ${who}`);
      // The photo is on a public CDN: the bot token is not sent there.
      const res = await fetch(photoUrl);
      if (!res.ok) throw new Error(`profile photo: HTTP ${res.status}`);
      const mimeType = (res.headers.get("content-type") ?? "").split(";")[0] ?? "";
      if (!mimeType.startsWith("image/")) throw new Error(`profile photo: not an image (${mimeType || "no type"})`);
      const [name, realName, title] = [text(p["display_name"]), text(p["real_name"]), text(p["title"])];
      return {
        user: { id: String(user["id"]), ...(name ? { name } : {}), ...(realName ? { realName } : {}), ...(title ? { title } : {}), photoUrl },
        photo: { data: Buffer.from(await res.arrayBuffer()).toString("base64"), mimeType },
      };
    },
    async image(id, channel) {
      const info = await call("files.info", { file: id });
      const file = isRecord(info["file"]) ? info["file"] : {};
      if (channel !== undefined && ![file["channels"], file["groups"], file["ims"]].flat().includes(channel)) throw new Error("that file is not shared in this channel");
      const url = slackImageUrl(file);
      if (!String(file["mimetype"] ?? "").startsWith("image/") || url === undefined) throw new Error(`slack file ${id} is not an image that can be shown (${String(file["mimetype"] ?? "no type")})`);
      const res = await steadyFetch(url, { headers: { Authorization: `Bearer ${options.botToken}` } }, AbortSignal.timeout(FILE_TIMEOUT_MS));
      if (!res.ok) throw new Error(`slack image: HTTP ${res.status}`);
      // A token Slack does not accept for files gets a sign-in page with status 200.
      const mimeType = (res.headers.get("content-type") ?? "").split(";")[0] ?? "";
      if (!VIEWABLE.has(mimeType)) throw new Error(`slack image: got ${mimeType || "no type"} instead of an image`);
      return { name: String(file["name"] ?? id), data: Buffer.from(await res.arrayBuffer()).toString("base64"), mimeType };
    },
    async reply(permalink, text) {
      const at = parsePermalink(permalink);
      if (at === undefined) throw new Error("not a Slack message permalink (…/archives/<channel>/p<ts>)");
      const body = htmlToSlack(text).trim();
      if (body === "") throw new Error("the reply is empty");
      const leak = publicLeak(body, []);
      if (leak !== undefined) throw new Error(`not posted: the text holds something a channel must not see (${leak})`);
      // The link may name a reply without its thread: Slack wants the thread's first message, or the answer lands under the wrong one.
      const r = await call("conversations.replies", { channel: at.channel, ts: at.threadTs ?? at.ts, limit: 1 });
      const linked = (Array.isArray(r["messages"]) ? r["messages"] : []).filter(isRecord)[0];
      if (linked === undefined) throw new Error("no message at that link");
      const root = String(linked["thread_ts"] ?? linked["ts"]);
      let first: string | undefined;
      for (const part of chunks(body)) {
        const rich = slackRichText(part);
        const sent = await call("chat.postMessage", { channel: at.channel, thread_ts: root, username: SLACK_BOT_NAME, text: part.replace(/\u200b/g, ""), ...(rich === undefined ? {} : { blocks: [rich] }), unfurl_links: false, unfurl_media: false });
        first ??= String(sent["ts"]);
      }
      return { posted: `${new URL(permalink).origin}/archives/${at.channel}/p${String(first).replace(".", "")}?thread_ts=${root}&cid=${at.channel}` };
    },
    async read(permalink, query) {
      // A link to the channel itself: its latest messages, each with the ts that opens its thread.
      const link = slackLink(permalink);
      const whole = link !== undefined && link.ts === undefined ? link.channel : undefined;
      const at = whole === undefined ? parsePermalink(permalink) : { channel: whole, ts: "", threadTs: undefined };
      if (!at) throw new Error("not a Slack message permalink (…/archives/<channel>/p<ts>) or channel link (…/archives/<channel>)");
      const root = at.threadTs ?? at.ts;
      const r = whole !== undefined ? await call("conversations.history", { channel: whole, limit: 50 }) : await call("conversations.replies", { channel: at.channel, ts: root, limit: 50 }).catch(async (e: unknown) => {
        // A public channel the bot is not in: search as the owner instead, held to the linked message's second.
        if (!(e instanceof Error && e.message.includes("not_in_channel"))) throw e;
        const sec = Math.floor(Number(at.ts));
        // "*" matches nothing and bot posts are left out unless asked for: a linked bot answer came back as no messages.
        const found = await search(`in:<#${at.channel}>${query === undefined ? "" : ` ${query}`}`, { channel: at.channel, after: sec - 1, before: sec + 1, limit: 20 }, { include_bots: true, include_message_blocks: true }).catch((s: unknown) => {
          throw new Error(`${e.message}; search fallback failed too: ${s instanceof Error ? s.message : String(s)}`);
        });
        // context_channel_id only ranks that channel first; keep just the linked channel's hits (a guest may read no other).
        const inChannel = found.filter((m) => isRecord(m) && (m["channelId"] === at.channel || (m["channelId"] === "" && String(m["permalink"] ?? "").includes(`/archives/${at.channel}/`))));
        return { ok: true, viaSearch: inChannel } as Json;
      });
      if (Array.isArray(r["viaSearch"])) return { channel: at.channel, viaSearch: true, messages: r["viaSearch"] };
      const raw = (Array.isArray(r["messages"]) ? r["messages"] : []).filter(isRecord);
      const names = new Map<string, string>();
      const nameOf = async (user: string): Promise<string> => {
        if (!names.has(user)) {
          const info = await call("users.info", { user }).catch(() => undefined);
          const u = info && isRecord(info["user"]) ? info["user"] : undefined;
          const profile = u && isRecord(u["profile"]) ? u["profile"] : undefined;
          names.set(user, String(profile?.["display_name"] || u?.["real_name"] || u?.["name"] || user));
        }
        return names.get(user) as string;
      };
      const messages = [];
      // Slack gives a channel's history newest first; a thread already comes oldest first.
      for (const m of whole === undefined ? raw : raw.reverse()) {
        const user = typeof m["user"] === "string" ? await nameOf(m["user"]) : String(m["username"] ?? m["bot_id"] ?? "?");
        const ts = String(m["ts"] ?? "");
        // "eyes 2 (one mine)": the bot's own marks are told apart, so what it left on a message can be checked.
        const reactions = (Array.isArray(m["reactions"]) ? m["reactions"] : []).filter(isRecord)
          .map((x) => `${String(x["name"])} ${String(x["count"])}${botId !== undefined && Array.isArray(x["users"]) && x["users"].includes(botId) ? " (one mine)" : ""}`);
        messages.push({ user, at: new Date(Number(ts) * 1000).toISOString(), ...(ts === at.ts ? { linked: true } : {}), ...(whole === undefined ? {} : { ts, ...(typeof m["reply_count"] === "number" ? { replies: m["reply_count"] } : {}) }), text: slackSaid(m, undefined), ...(reactions.length === 0 ? {} : { reactions }) });
      }
      return { channel: at.channel, messages };
    },
    useAppToken(token) {
      appToken = token;
      options.log("slack: app token replaced, reconnecting");
      socket?.close();
    },
  };
}
