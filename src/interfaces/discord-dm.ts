import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultPaths } from "../config/paths.ts";
import type { Event } from "../orchestrator/event.ts";
import type { Rule } from "../orchestrator/pipeline.ts";
import type { Interface, Submit } from "./interface.ts";
import { SECRETS } from "../supervisor/tree-guard.ts";
import { currentPrivateTerms } from "../guard/outbound.ts";
import { withStage } from "../requests/stage.ts";

export const DISCORD = "DiscordDM";
const API = "https://discord.com/api/v10";
/** DIRECT_MESSAGES (1 << 12) | MESSAGE_CONTENT (1 << 15): the owner's DMs with their text. */
const INTENTS = (1 << 12) | (1 << 15);
const MAX_LEN = 2000;
/**
 * /rqq: a quick question answered in its own one-shot thread, from anywhere the owner is. contexts [0, 1, 2]: servers, the
 * DM with the bot, and other DMs and group DMs. integration_types [0, 1]: guild or user install; the user install is what
 * makes it work in servers and DMs the bot is not in. Only the owner may use it (checked by user id on every interaction).
 */
const RQQ = {
  name: "rqq",
  description: "메인 대화와 따로, 한 번 답하고 끝나는 새 세션에 묻기",
  type: 1,
  options: [{ type: 3, name: "prompt", description: "물을 것", required: true }],
  contexts: [0, 1, 2],
  integration_types: [0, 1],
};

/**
 * A message command (Apps → "rhobot에게 묻기" on a message): a user install cannot read a channel it is not in, so the
 * message the owner picks is the context, carried in the interaction's resolved data. Same one-shot flow as /rqq.
 */
const ASK = { name: "rhobot에게 묻기", type: 3, contexts: [0, 1, 2], integration_types: [0, 1] };

/** The picked message as the question: who wrote it, its text quoted, and its attachments' links. */
export function askText(data: Json): string {
  const resolved = isRecord(data["resolved"]) && isRecord(data["resolved"]["messages"]) ? data["resolved"]["messages"] : {};
  const m = typeof data["target_id"] === "string" && isRecord(resolved[data["target_id"]]) ? (resolved[data["target_id"]] as Json) : {};
  const author = isRecord(m["author"]) ? String(m["author"]["global_name"] ?? m["author"]["username"] ?? "?") : "?";
  const content = typeof m["content"] === "string" ? m["content"] : "";
  const files = Array.isArray(m["attachments"]) ? m["attachments"].filter(isRecord).map((a) => String(a["url"] ?? "")).filter(Boolean) : [];
  const quoted = content === "" ? "> (글 없음)" : content.split("\n").map((l) => `> ${l}`).join("\n");
  return [`Discord 메시지를 골라 물었어. 이 메시지를 읽고 답해 줘(작성자: ${author}).`, quoted, ...files.map((f) => `첨부: ${f}`)].join("\n");
}

/**
 * Outside the DM with the bot, a /rqq answer is read by everyone in that channel. What must never land there, even when the
 * owner asks: credentials and the operator's work and private words (private/terms.md). Such an answer goes to the owner's
 * DM instead and the public reply only says so. A code check, because a prompt rule alone is talked around.
 */
export function publicLeak(text: string, terms: readonly string[], own: readonly string[] = []): string | undefined {
  for (const [pattern, what] of SECRETS) if (pattern.test(text)) return what;
  const low = text.toLowerCase();
  if (terms.some((t) => low.includes(t.toLowerCase()))) return "private term";
  return quotesOwn(text, own) ? "own instructions" : undefined;
}

const OWN_SPAN = 60;
const squash = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
/**
 * Whether text carries a verbatim run of OWN_SPAN chars from rhobot's own instructions (memory blocks, the thread prompt).
 * Catches an answer that pastes them, not a determined extraction (rewording beats it); the prompt rule covers the rest.
 */
export function quotesOwn(text: string, own: readonly string[]): boolean {
  const t = squash(text);
  if (t.length < OWN_SPAN) return false;
  const spans = new Set<string>();
  for (let i = 0; i + OWN_SPAN <= t.length; i += 8) spans.add(t.slice(i, i + OWN_SPAN));
  return own.some((src) => {
    const s = squash(src);
    for (const span of spans) if (s.includes(span)) return true;
    return false;
  });
}

let ownCache: { at: number; texts: string[] } | undefined;
/** Memory block bodies and the agent thread prompt, re-read at most every 60 s. */
function currentOwnInstructions(): string[] {
  const now = Date.now();
  if (ownCache !== undefined && now - ownCache.at < 60_000) return ownCache.texts;
  const texts: string[] = [];
  try {
    const dir = join(defaultPaths().dataDir, "memory", "blocks");
    if (existsSync(dir)) for (const f of readdirSync(dir)) if (f.endsWith(".md")) texts.push(readFileSync(join(dir, f), "utf8").replace(/^---\n[\s\S]*?\n---\n?/, ""));
  } catch { /* no blocks: nothing to compare */ }
  try {
    texts.push(readFileSync(fileURLToPath(new URL("../../config/agent-thread.md", import.meta.url)), "utf8"));
  } catch { /* prompt file missing: blocks alone */ }
  ownCache = { at: now, texts };
  return texts;
}

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Discord takes Markdown; the agent writes Telegram HTML (or Discord Markdown directly), so HTML tags are mapped and the rest
 * stripped. Only tag-shaped <...> go: Discord's own <t:unix:R> timestamps, <@id> mentions and <https://...> links stay.
 */
export function htmlToDiscord(html: string): string {
  return html
    .replace(/<a\s+href="([^"]*)"[^>]*>(.*?)<\/a>/gis, (_m, href: string, text: string) => (text === href ? href : `[${text}](${href})`))
    .replace(/<pre>\s*<code\s+class="language-([\w+-]+)">(.*?)<\/code>\s*<\/pre>/gis, (_m, lang: string, body: string) => `\`\`\`${lang}\n${body}\n\`\`\``)
    .replace(/<\/?(b|strong)>/gi, "**")
    .replace(/<\/?(i|em)>/gi, "*")
    .replace(/<\/?(u|ins)>/gi, "__")
    .replace(/<\/?(s|strike|del)>/gi, "~~")
    .replace(/<\/?code>/gi, "`")
    .replace(/<\/?pre>/gi, "```")
    .replace(/<tg-spoiler>(.*?)<\/tg-spoiler>/gis, "||$1||")
    .replace(/<span\s+class="tg-spoiler">(.*?)<\/span>/gis, "||$1||")
    .replace(/<blockquote[^>]*>(.*?)<\/blockquote>/gis, (_m, body: string) => body.split("\n").map((l) => `> ${l}`).join("\n"))
    .replace(/<\/?[a-zA-Z][\w-]*(\s[^>]*)?\/?>/g, "")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&amp;/g, "&");
}

/** A button label: Discord caps it at 80 characters. */
const label = (s: string): string => (s.length > 80 ? `${s.slice(0, 79)}…` : s);

/** A decision's options as button rows (Discord allows 5 rows of 5), the first one primary. */
function decisionRows(opts: string[]): Json[] {
  const rows: Json[] = [];
  for (let r = 0; r < opts.length; r += 5) {
    rows.push({ type: 1, components: opts.slice(r, r + 5).map((o, k) => ({ type: 2, style: r + k === 0 ? 1 : 2, label: label(o), custom_id: `decision:${r + k}` })) });
  }
  return rows;
}

/** payload.replyTo (a Discord message id, a string) as the send body's reference; a deleted message still lets the answer go out unattached. */
export function replyReference(payload: unknown): Json {
  const id = isRecord(payload) ? payload["replyTo"] : undefined;
  return typeof id === "string" && /^\d+$/.test(id) ? { message_reference: { message_id: id, fail_if_not_exists: false } } : {};
}

function chunks(text: string): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > MAX_LEN) {
    const cut = rest.lastIndexOf("\n", MAX_LEN) > MAX_LEN / 2 ? rest.lastIndexOf("\n", MAX_LEN) : MAX_LEN;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, "");
  }
  if (rest !== "") out.push(rest);
  return out;
}

/**
 * A /rqq event's address: rqq:<interaction id>:<DM channel>. What its thread says goes into that interaction's own response
 * (the command answers itself); the channel is the fallback once the interaction is gone (a restart, past 15 minutes).
 */
function rqqAddress(payload: Json): string | undefined {
  const channelId = payload["channelId"];
  if (typeof channelId !== "string") return undefined;
  return typeof payload["rqq"] === "string" ? `rqq:${payload["rqq"]}:${channelId}` : channelId;
}

/**
 * The Discord conversation is its own main conversation, apart from Telegram's: every DM from the owner goes to one thread
 * while it is open; with none open it starts one at that DM channel, and the host learns it from onRoute.
 */
export function discordMainRule(main: () => string | undefined, unclaimed: (event: Event) => void): Rule {
  return {
    name: "discord-main",
    evaluate(event) {
      if (event.source !== DISCORD || event.type !== "discord.message" || event.threadId !== undefined || !isRecord(event.payload)) return "pass";
      // /rqq: a one-shot question in a fresh thread apart from the main conversation, answered as the command's own response.
      if (event.payload["oneShot"] === true) {
        const address = rqqAddress(event.payload);
        return address !== undefined ? { route: { newThread: { interface: DISCORD, address } } } : "pass";
      }
      const thread = main();
      if (thread !== undefined) return { route: { thread } };
      const channelId = event.payload["channelId"];
      if (typeof channelId !== "string") return "pass";
      unclaimed(event);
      return { route: { newThread: { interface: DISCORD, address: channelId } } };
    },
  };
}

/** stateFile keeps the open questions across restarts: a deploy restarts rhobot while its own approval question waits. */
/** external: the supervisor holds the gateway (src/supervisor/discord-gateway.ts) and hands its dispatches to dispatch(). */
export type DiscordDmOptions = { token: string; log: (message: string) => void; stateFile?: string; external?: boolean };

/** channel and content: where the question's last message is and what it says, so retire/release can edit it in place. held: buttons not shown yet. */
type Asked = { id: string; kind: string; options: string[]; at?: number; channel?: string; content?: string; held?: boolean };
/** How long a free-text question waits for the next plain message to be its answer. */
const INPUT_TTL_MS = 30 * 60_000;
/** An interaction token can edit its response for 15 minutes; a little short of that, the answer goes to the DM instead. */
const INTERACTION_TTL_MS = 14 * 60_000;

function loadAsked(file: string | undefined): Map<string, Asked> {
  if (file === undefined || !existsSync(file)) return new Map();
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return new Map(isRecord(raw) ? Object.entries(raw).filter((e): e is [string, Asked] => isRecord(e[1]) && typeof e[1]["id"] === "string") : []);
  } catch {
    return new Map();
  }
}

/**
 * Discord DM chat with the application's owner over the Gateway (no library): only the owner's DMs become discord.message
 * events, and what a thread sends goes to the DM channel in its address. A decision is answered by its buttons.
 */
export function createDiscordDm(options: DiscordDmOptions): {
  iface: Interface;
  start(submit: Submit): Promise<void>;
  stop(): void;
  retire(requestId: string, note: string): Promise<void>;
  release(requestId: string, note: string): Promise<void>;
  stage(requestId: string, stage: string): Promise<void>;
  dispatch(t: string, d: unknown, ack?: 5 | 6): void;
} {
  const headers = { Authorization: `Bot ${options.token}`, "Content-Type": "application/json" };
  const rest = async (method: string, path: string, body?: unknown): Promise<unknown> => {
    const res = await fetch(`${API}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    if (res.status === 429) {
      const wait = Number(((await res.json()) as Json)["retry_after"] ?? 1);
      await new Promise((r) => setTimeout(r, wait * 1000));
      return rest(method, path, body);
    }
    if (!res.ok) throw new Error(`discord ${method} ${path}: ${res.status} ${(await res.text()).slice(0, 200)}`);
    return res.status === 204 ? undefined : res.json();
  };
  let ownerId: string | undefined;
  let socket: WebSocket | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let seq: number | null = null;
  let stopped = false;
  /** Bot message id → the request it asked (request_input / request_decision), so a button on it or the next plain message answers that request. */
  const asked = loadAsked(options.stateFile);
  const saveAsked = () => {
    if (options.stateFile === undefined) return;
    try {
      const tmp = `${options.stateFile}.tmp`;
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(asked)));
      renameSync(tmp, options.stateFile);
    } catch (error) {
      options.log(`discord: saving open questions failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const forget = (messageId: string) => {
    asked.delete(messageId);
    saveAsked();
  };
  const typing = new Map<string, ReturnType<typeof setInterval>>();
  /** Open /rqq interactions by id: where their answer goes (the interaction webhook) and whether it has a first part yet. */
  const rqqs = new Map<string, { appId: string; token: string; at: number; answered: boolean; public: boolean }>();
  /** The owner's DM channel with the bot: where a /rqq asked elsewhere falls back, and where a leaking answer goes instead. */
  let ownerDm: string | undefined;
  const dmChannel = async (): Promise<string | undefined> => {
    if (ownerDm !== undefined || ownerId === undefined) return ownerDm;
    const ch = (await rest("POST", "/users/@me/channels", { recipient_id: ownerId }).catch(() => undefined)) as Json | undefined;
    if (ch !== undefined && typeof ch["id"] === "string") ownerDm = ch["id"];
    return ownerDm;
  };

  const sendTyping = (channel: string) => void rest("POST", `/channels/${channel}/typing`).catch(() => {});

  const iface: Interface = {
    name: DISCORD,
    describe: "디스코드 DM으로 사용자와 나누는 대화(텔레그램과 별개인 메인 대화)",
    addressOf(event) {
      return isRecord(event.payload) ? rqqAddress(event.payload) : undefined;
    },
    async deliver(event, ctx) {
      // A thread not opened from Discord (drive, an event) that sends here has no address: like Telegram's defaultAddress,
      // that means the owner's DM. Discord's DM channel id is not the user id, so it is looked up rather than a static default.
      const address = typeof ctx.address === "string" ? ctx.address : await dmChannel();
      if (address === undefined) throw new Error("discord: no DM channel address (owner DM channel not resolved)");
      const p = event.payload;
      const one = /^rqq:([^:]+):(.+)$/.exec(address);
      const channel = one?.[2] ?? address;
      // /rqq: the answer is the command's own response (its "생각 중…" becomes the answer, more parts follow it).
      const interaction = one?.[1] === undefined ? undefined : rqqs.get(one[1]);
      // A question (request_input/decision) or a link button goes to the DM channel below, where buttons and `asked` work.
      const plain = !(isRecord(p) && (isRecord(p["request"]) || isRecord(p["button"])));
      if (interaction !== undefined && plain && Date.now() - interaction.at < INTERACTION_TTL_MS) {
        if (event.type === "reaction") return { where: `discord /rqq ${one?.[1]}` };
        const text = typeof p === "string" ? p : isRecord(p) && typeof p["text"] === "string" ? p["text"] : JSON.stringify(p);
        const hook = `/webhooks/${interaction.appId}/${interaction.token}`;
        const leak = interaction.public ? publicLeak(text, currentPrivateTerms(), currentOwnInstructions()) : undefined;
        if (leak !== undefined) {
          // Others can read this channel: the answer goes to the owner's DM, the public reply only points there.
          for (const part of chunks(htmlToDiscord(text))) await rest("POST", `/channels/${channel}/messages`, { content: part, allowed_mentions: { parse: [] } });
          const note = { content: "-# 답에 공개하면 안 되는 정보가 있어서 DM으로 보냈어.", allowed_mentions: { parse: [] } };
          if (interaction.answered) await rest("POST", hook, note);
          else await rest("PATCH", `${hook}/messages/@original`, note);
          interaction.answered = true;
          options.log(`discord: /rqq ${one?.[1]} answer held back from a public channel (${leak}), sent to DM`);
          return { where: `discord DM ${channel} (held back from public /rqq: ${leak})` };
        }
        for (const part of chunks(htmlToDiscord(text))) {
          if (interaction.answered) await rest("POST", hook, { content: part, allowed_mentions: { parse: [] } });
          else await rest("PATCH", `${hook}/messages/@original`, { content: part, allowed_mentions: { parse: [] } });
          interaction.answered = true;
        }
        return { where: `discord /rqq ${one?.[1]}` };
      }
      // A reaction (the react tool) marks the user's message with an emoji.
      if (event.type === "reaction") {
        const id = isRecord(p) ? p["messageId"] : undefined;
        const emoji = isRecord(p) ? p["emoji"] : undefined;
        // The id goes into the API path: only a snowflake, so no other value can steer the bot-token request elsewhere.
        if (!/^\d+$/.test(String(id)) || typeof emoji !== "string") throw new Error(`discord: reaction ${event.id} without a message snowflake and emoji`);
        await rest("PUT", `/channels/${channel}/messages/${String(id)}/reactions/${encodeURIComponent(emoji)}/@me`);
        return { where: `discord DM ${channel}` };
      }
      // A file (send_file) is uploaded as an attachment, with its caption as the message text; without this the user saw only "[파일 name]".
      if (event.type === "file" && isRecord(p)) {
        const name = typeof p["fileName"] === "string" ? p["fileName"] : typeof p["path"] === "string" ? (p["path"].split("/").pop() ?? "file") : "file";
        const data = typeof p["content"] === "string" ? Buffer.from(p["content"], "utf8") : typeof p["path"] === "string" ? readFileSync(p["path"]) : undefined;
        if (data === undefined) throw new Error("discord: a file without content or path");
        const form = new FormData();
        const caption = typeof p["caption"] === "string" ? htmlToDiscord(p["caption"]).slice(0, MAX_LEN) : "";
        form.append("payload_json", JSON.stringify({ content: caption, allowed_mentions: { parse: [] }, attachments: [{ id: 0, filename: name }] }));
        form.append("files[0]", new Blob([new Uint8Array(data)]), name);
        const res = await fetch(`${API}/channels/${channel}/messages`, { method: "POST", headers: { Authorization: headers.Authorization }, body: form });
        if (!res.ok) throw new Error(`discord file upload: ${res.status} ${(await res.text()).slice(0, 200)}`);
        return { where: `discord DM ${channel} (file ${name})` };
      }
      const text = typeof p === "string" ? p : isRecord(p) && typeof p["text"] === "string" ? p["text"] : JSON.stringify(p);
      const request = isRecord(p) && isRecord(p["request"]) && typeof p["request"]["id"] === "string" ? p["request"] : undefined;
      const opts = request && Array.isArray(request["options"]) ? request["options"].map(String) : [];
      // A decision's options become buttons (Discord allows 5 rows of 5); past that it is answered in the panel, not by text.
      const asButtons = opts.length > 0 && opts.length <= 25;
      // request.held: someone else answers first (the AI deploy review); the buttons come later with release().
      const held = request?.["held"] === true;
      const hint = opts.length > 0 && !asButtons ? `\n${opts.map((o, i) => `${i + 1}) ${o}`).join("\n")}\n(선택지가 많아 버튼을 못 달았어, 패널에서 골라 줘)` : "";
      // A question carries when it was asked as a Discord timestamp ("3분 전", kept current by the client): a stuck one shows.
      const askedAt = request ? `\n🕒 <t:${Math.floor(Date.now() / 1000)}:R>` : "";
      const button = isRecord(p) && isRecord(p["button"]) && typeof p["button"]["text"] === "string" && typeof p["button"]["url"] === "string" && /^https?:\/\//.test(p["button"]["url"]) ? p["button"] : undefined;
      // A link button's url is capped at 512 characters (a secret page's one-time key is longer): such a link goes in the text.
      const longLink = button !== undefined && (button["url"] as string).length > 512;
      const body = htmlToDiscord(text) + (longLink ? `\n[${button["text"] as string}](${button["url"] as string})` : "") + hint + askedAt;
      const rows: Json[] = asButtons && !held ? decisionRows(opts) : [];
      if (button !== undefined && !longLink) rows.push({ type: 1, components: [{ type: 2, style: 5, label: label(button["text"] as string), url: button["url"] }] });
      const parts = chunks(body);
      const ids: string[] = [];
      for (const [n, part] of parts.entries()) {
        const components = n === parts.length - 1 && rows.length > 0 ? { components: rows } : {};
        const sent = (await rest("POST", `/channels/${channel}/messages`, { content: part, allowed_mentions: { parse: [] }, ...components, ...(n === 0 ? replyReference(p) : {}) })) as Json;
        if (typeof sent["id"] === "string") ids.push(sent["id"]);
      }
      const last = ids.at(-1);
      if (request && last !== undefined) {
        asked.set(last, { id: request["id"] as string, kind: String(request["kind"] ?? "input"), options: opts, at: Date.now(), channel, content: parts.at(-1) ?? "", ...(held && asButtons ? { held: true } : {}) });
        for (const old of [...asked.keys()].slice(0, Math.max(0, asked.size - 50))) asked.delete(old);
        saveAsked();
      }
      return { where: `discord DM ${channel}` };
    },
    composing(state, address) {
      // A /rqq shows Discord's own "생각 중…" until its answer replaces it.
      if (typeof address !== "string" || address.startsWith("rqq:")) return;
      clearInterval(typing.get(address));
      typing.delete(address);
      if (state === "start") {
        sendTyping(address);
        typing.set(address, setInterval(() => sendTyping(address), 8_000));
      }
    },
  };

  const onMessage = (submit: Submit, m: Json) => {
    const author = isRecord(m["author"]) ? m["author"] : undefined;
    if (m["guild_id"] !== undefined || author === undefined || author["bot"] === true || author["id"] !== ownerId) return;
    const channelId = String(m["channel_id"]);
    const text = typeof m["content"] === "string" ? m["content"] : "";
    // A decision (approvals among them) is answered only by pressing its button, never by text. A free-text question is
    // answered by the next plain message, only while it is the last question asked and fresh: an older one may have been
    // answered elsewhere (panel, Telegram), and a stale guess would swallow ordinary chat.
    const last = [...asked.entries()].at(-1);
    if (last !== undefined && last[1].kind !== "decision" && text.trim() !== "" && Date.now() - (last[1].at ?? 0) < INPUT_TTL_MS) {
      forget(last[0]);
      // Answered elsewhere already (no open request took it): the message is ordinary chat, not lost.
      if (submit(DISCORD, { type: "user.input", payload: { requestId: last[1].id, text } }) !== false) return;
    }
    const files = (o: Json) => (Array.isArray(o["attachments"]) ? o["attachments"].filter(isRecord).map((a) => ({ url: a["url"], fileName: a["filename"], mimeType: a["content_type"] })) : []);
    // A forward (message_snapshots) or a sticker carries no content of its own: without these the event arrives empty.
    const snapshots = Array.isArray(m["message_snapshots"]) ? m["message_snapshots"].filter(isRecord).map((s) => (isRecord(s["message"]) ? s["message"] : {})) : [];
    const attachments = [...files(m), ...snapshots.flatMap(files)];
    const forwarded = snapshots.map((s) => (typeof s["content"] === "string" ? s["content"] : "")).filter((t) => t !== "");
    const stickers = Array.isArray(m["sticker_items"]) ? m["sticker_items"].filter(isRecord).map((s) => ({ id: s["id"], name: s["name"], url: `https://media.discordapp.net/stickers/${String(s["id"])}.png` })) : [];
    // A Discord reply: what it points at is the message's subject ("이런 거"), so it travels as payload.replyTo like Telegram's.
    const ref = isRecord(m["referenced_message"]) ? m["referenced_message"] : undefined;
    const replyTo = ref === undefined ? undefined : { messageId: ref["id"], text: typeof ref["content"] === "string" ? ref["content"] : "", fromBot: isRecord(ref["author"]) && ref["author"]["bot"] === true };
    submit(DISCORD, { type: "discord.message", payload: { channelId, userId: ownerId, messageId: m["id"], text, ...(replyTo ? { replyTo } : {}), ...(attachments.length > 0 ? { attachments } : {}), ...(forwarded.length > 0 ? { forwarded } : {}), ...(stickers.length > 0 ? { stickers } : {}) } });
  };

  /** A slash command (only /rqq): the owner's becomes a one-shot discord.message; anyone else's is refused, seen only by them. */
  const onInteraction = (submit: Submit, i: Json, ack?: 5 | 6) => {
    if ((i["type"] !== 2 && i["type"] !== 3) || typeof i["id"] !== "string" || typeof i["token"] !== "string") return;
    const user = isRecord(i["user"]) ? i["user"] : isRecord(i["member"]) && isRecord(i["member"]["user"]) ? i["member"]["user"] : undefined;
    const data = isRecord(i["data"]) ? i["data"] : {};
    const hookOf = `/webhooks/${String(i["application_id"])}/${i["token"]}`;
    // Acknowledged already by the supervisor (deferred): the same answer goes through the interaction webhook instead.
    // 5/6 (defer) need nothing more; 7 (update the message) and a reply after a deferred reply edit the original; a reply
    // after a deferred update is a follow-up.
    const send = (body: Json): Promise<unknown> => {
      if (ack === undefined) return rest("POST", `/interactions/${i["id"]}/${i["token"]}/callback`, body);
      const payload = isRecord(body["data"]) ? body["data"] : {};
      if (body["type"] === 5 || body["type"] === 6) return Promise.resolve();
      if (body["type"] === 7 || (body["type"] === 4 && ack === 5)) return rest("PATCH", `${hookOf}/messages/@original`, payload);
      return rest("POST", hookOf, payload);
    };
    const callback = (body: Json) =>
      send(body).catch((e: unknown) => options.log(`discord: interaction reply failed: ${e instanceof Error ? e.message : String(e)}`));
    const reply = (content: string, ephemeral: boolean) => callback({ type: 4, data: { content, allowed_mentions: { parse: [] }, ...(ephemeral ? { flags: 64 } : {}) } });
    const channelId = typeof i["channel_id"] === "string" ? i["channel_id"] : isRecord(i["channel"]) && typeof i["channel"]["id"] === "string" ? i["channel"]["id"] : undefined;
    if (user?.["id"] !== ownerId || channelId === undefined) return void reply("이 봇은 주인만 쓸 수 있어.", true);
    // Buttons live only on messages in the bot DM; a component from anywhere else is not ours to answer.
    if (i["type"] === 3 && i["guild_id"] !== undefined) return void reply("지난 질문이야.", true);
    // A decision button: answers the request its message asked, then the message shows the pick and loses its buttons.
    if (i["type"] === 3) {
      const message = isRecord(i["message"]) ? i["message"] : {};
      const messageId = typeof message["id"] === "string" ? message["id"] : "";
      const request = asked.get(messageId);
      const index = /^decision:(\d+)$/.exec(String(data["custom_id"] ?? ""))?.[1];
      const choice = request !== undefined && index !== undefined ? request.options[Number(index)] : undefined;
      if (request === undefined || choice === undefined) return void reply("이미 답했거나 지난 질문이야.", true);
      forget(messageId);
      const content = typeof message["content"] === "string" ? message["content"] : "";
      // Answered or closed elsewhere (panel, Telegram, a superseded deploy layer): say so and drop the buttons, never show it as picked.
      if (submit(DISCORD, { type: "user.decision", payload: { requestId: request.id, choice } }) === false) {
        return void callback({ type: 7, data: { content: `${content}\n→ (이미 닫힌 질문이라 반영 안 됐어)`.slice(0, MAX_LEN), components: [], allowed_mentions: { parse: [] } } });
      }
      return void callback({ type: 7, data: { content: `${content}\n→ **${choice}**`.slice(0, MAX_LEN), components: [], allowed_mentions: { parse: [] } } });
    }
    if (data["name"] !== RQQ.name && data["name"] !== ASK.name) return void reply("모르는 명령이야.", true);
    const option = Array.isArray(data["options"]) ? data["options"].filter(isRecord).find((o) => o["name"] === "prompt") : undefined;
    const text = data["name"] === ASK.name ? askText(data) : typeof option?.["value"] === "string" ? option["value"] : "";
    // Deferred: Discord shows "생각 중…" under the command (which already shows the question) until the answer replaces it.
    void callback({ type: 5 });
    // context 1: the DM with the bot. Anywhere else (a server, another DM, a group DM) other people read the answer.
    const isPublic = i["context"] !== 1;
    const appId = typeof i["application_id"] === "string" ? i["application_id"] : undefined;
    const id = i["id"];
    if (appId !== undefined) {
      rqqs.set(id, { appId, token: i["token"], at: Date.now(), answered: false, public: isPublic });
      for (const [old, r] of rqqs) if (Date.now() - r.at > INTERACTION_TTL_MS) rqqs.delete(old);
    }
    const go = (fallback: string) =>
      submit(DISCORD, { type: "discord.message", payload: { channelId: fallback, userId: ownerId, text, oneShot: true, ...(isPublic ? { public: true } : {}), ...(appId !== undefined ? { rqq: id } : {}) } });
    // The fallback channel (questions, buttons, past 15 minutes, a held-back answer) is always the owner's DM with the bot.
    if (!isPublic) return void go(channelId);
    void dmChannel().then((dm) => {
      if (dm !== undefined) return void go(dm);
      options.log(`discord: /rqq ${id} outside the bot DM, but the owner's DM channel could not be opened`);
      void rest("PATCH", `/webhooks/${appId}/${i["token"]}/messages/@original`, { content: "DM 채널을 못 열어서 답할 수 없어." }).catch(() => {});
    });
  };

  const connect = (submit: Submit, url: string) => {
    const ws = new WebSocket(`${url}?v=10&encoding=json`);
    socket = ws;
    ws.addEventListener("message", (msg) => {
      const frame = JSON.parse(String(msg.data)) as { op: number; d: unknown; s: number | null; t: string | null };
      if (frame.s !== null) seq = frame.s;
      if (frame.op === 10 && isRecord(frame.d)) {
        clearInterval(heartbeat);
        heartbeat = setInterval(() => ws.send(JSON.stringify({ op: 1, d: seq })), Number(frame.d["heartbeat_interval"]));
        ws.send(JSON.stringify({ op: 2, d: { token: options.token, intents: INTENTS, properties: { os: "darwin", browser: "rhobot", device: "rhobot" } } }));
      } else if (frame.op === 1) ws.send(JSON.stringify({ op: 1, d: seq }));
      else if ((frame.op === 7 || frame.op === 9) && !stopped) ws.close();
      else if (frame.op === 0 && frame.t === "READY") options.log("discord: connected");
      else if (frame.op === 0 && frame.t === "MESSAGE_CREATE" && isRecord(frame.d)) onMessage(submit, frame.d);
      else if (frame.op === 0 && frame.t === "INTERACTION_CREATE" && isRecord(frame.d)) onInteraction(submit, frame.d);
    });
    ws.addEventListener("close", (e) => {
      clearInterval(heartbeat);
      if (stopped) return;
      options.log(`discord: gateway closed (${e.code}), reconnecting`);
      // 4004 bad token, 4013/4014 intents not allowed: reconnecting cannot fix these.
      if ([4004, 4013, 4014].includes(e.code)) {
        options.log("discord: check the bot token and enable Message Content Intent in the Developer Portal");
        return;
      }
      setTimeout(() => connect(submit, url), 5_000);
    });
  };

  /** Set once start() knows the owner: dispatches before that wait in early. */
  let started: Submit | undefined;
  const early: [string, unknown, 5 | 6 | undefined][] = [];
  /** One gateway dispatch, from this process's own gateway or the supervisor's (external). */
  function dispatch(t: string, d: unknown, ack?: 5 | 6): void {
    if (started === undefined) return void early.push([t, d, ack]);
    if (!isRecord(d)) return;
    if (t === "MESSAGE_CREATE") onMessage(started, d);
    else if (t === "INTERACTION_CREATE") onInteraction(started, d, ack);
  }

  const findAsked =(requestId: string): [string, Asked] | undefined => [...asked.entries()].find(([, a]) => a.id === requestId);
  const edit = (messageId: string, at: Asked, content: string, components: Json[]) =>
    rest("PATCH", `/channels/${at.channel}/messages/${messageId}`, { content: content.slice(0, MAX_LEN), components, allowed_mentions: { parse: [] } });

  return {
    iface,
    /** A request answered or closed elsewhere (AI review approved it, the panel, a superseded layer): the note joins the message and its buttons go. Never throws. */
    async retire(requestId, note) {
      const found = findAsked(requestId);
      if (found === undefined) return;
      const [messageId, at] = found;
      forget(messageId);
      if (at.channel === undefined || at.content === undefined) return;
      await edit(messageId, at, `${at.content}\n⏭ ${note}`, []).catch((e: unknown) => options.log(`discord: retiring ${requestId} failed: ${e instanceof Error ? e.message : String(e)}`));
    },
    /** A held decision's progress (where the AI review is): its stage section is rewritten in place, still without buttons. Never throws. */
    async stage(requestId, stage) {
      const found = findAsked(requestId);
      if (found === undefined) return;
      const [messageId, at] = found;
      if (at.channel === undefined || at.content === undefined || at.held !== true) return;
      const content = withStage(at.content, stage).slice(0, MAX_LEN);
      if (content === at.content) return;
      asked.set(messageId, { ...at, content });
      saveAsked();
      await edit(messageId, at, content, []).catch((e: unknown) => options.log(`discord: staging ${requestId} failed: ${e instanceof Error ? e.message : String(e)}`));
    },
    /** A held decision now needs the user: the note joins the message and its buttons appear. Never throws. */
    async release(requestId, note) {
      const found = findAsked(requestId);
      if (found === undefined) return;
      const [messageId, at] = found;
      if (at.channel === undefined || at.content === undefined || at.held !== true) return;
      const content = `${at.content}\n${htmlToDiscord(note)}`.slice(0, MAX_LEN);
      const { held: _held, ...kept } = at;
      asked.set(messageId, { ...kept, content });
      saveAsked();
      await edit(messageId, at, content, decisionRows(at.options)).catch((e: unknown) => options.log(`discord: releasing ${requestId} failed: ${e instanceof Error ? e.message : String(e)}`));
    },
    async start(submit) {
      const app = (await rest("GET", "/oauth2/applications/@me")) as Json;
      const owner = isRecord(app["owner"]) ? app["owner"]["id"] : undefined;
      if (typeof owner !== "string") throw new Error("discord: the application has no owner");
      ownerId = owner;
      // The app's commands are only rhobot's, so a bulk overwrite keeps them exactly this list.
      if (typeof app["id"] === "string") {
        // A command's integration_types only count where the app itself supports that install context, and new apps
        // support only guild install: without USER_INSTALL ("1") here, /rqq never shows in servers or group DMs the bot
        // is not in. The keys of integration_types_config are the supported contexts, so add "1" when it is missing.
        const config = isRecord(app["integration_types_config"]) ? app["integration_types_config"] : {};
        options.log(`discord: app install contexts ${JSON.stringify(Object.keys(config))}, user installs ${String(app["approximate_user_install_count"] ?? "?")}`);
        if (!("1" in config)) {
          await rest("PATCH", "/applications/@me", {
            integration_types_config: { ...config, "0": config["0"] ?? {}, "1": { oauth2_install_params: { scopes: ["applications.commands"], permissions: "0" } } },
          })
            .then(() => options.log("discord: enabled user install for the app"))
            .catch((e: unknown) => options.log(`discord: enabling user install failed: ${e instanceof Error ? e.message : String(e)}`));
        }
        // A user install (no shared server needed) for the slash commands: the owner opens this link once.
        options.log(`discord: user install link https://discord.com/oauth2/authorize?client_id=${app["id"]}&integration_type=1&scope=applications.commands`);
        await rest("PUT", `/applications/${app["id"]}/commands`, [RQQ, ASK])
          .then((r: unknown) => {
            // What Discord actually stored, so a command missing from autocomplete can be told apart from a client cache.
            const cmds = Array.isArray(r) ? r : [];
            options.log(`discord: registered ${cmds.map((c) => (isRecord(c) ? `${String(c["name"])} contexts=${JSON.stringify(c["contexts"])} integration_types=${JSON.stringify(c["integration_types"])}` : "?")).join(", ")}`);
          })
          .catch((e: unknown) => options.log(`discord: registering commands failed: ${e instanceof Error ? e.message : String(e)}`));
      }
      started = submit;
      for (const [t, d, ack] of early.splice(0)) dispatch(t, d, ack);
      if (options.external) return void options.log("discord: gateway held by the supervisor");
      const gateway = (await rest("GET", "/gateway/bot")) as Json;
      connect(submit, String(gateway["url"]));
    },
    dispatch,
    stop() {
      stopped = true;
      clearInterval(heartbeat);
      for (const t of typing.values()) clearInterval(t);
      socket?.close();
    },
  };
}
