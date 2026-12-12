import type { Event } from "../orchestrator/event.ts";
import type { Rule } from "../orchestrator/pipeline.ts";
import type { Interface, Submit } from "./interface.ts";

export const DISCORD = "DiscordDM";
const API = "https://discord.com/api/v10";
/** DIRECT_MESSAGES (1 << 12) | MESSAGE_CONTENT (1 << 15): the owner's DMs with their text. */
const INTENTS = (1 << 12) | (1 << 15);
const MAX_LEN = 2000;

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** Discord takes Markdown; the agent writes Telegram HTML, so the few tags it uses are mapped and the rest stripped. */
export function htmlToDiscord(html: string): string {
  return html
    .replace(/<a\s+href="([^"]*)"[^>]*>(.*?)<\/a>/gis, (_m, href: string, text: string) => (text === href ? href : `[${text}](${href})`))
    .replace(/<\/?(b|strong)>/gi, "**")
    .replace(/<\/?(i|em)>/gi, "*")
    .replace(/<\/?code>/gi, "`")
    .replace(/<\/?pre>/gi, "```")
    .replace(/<tg-spoiler>(.*?)<\/tg-spoiler>/gis, "||$1||")
    .replace(/<blockquote>(.*?)<\/blockquote>/gis, (_m, body: string) => body.split("\n").map((l) => `> ${l}`).join("\n"))
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&amp;/g, "&");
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
 * The Discord conversation is its own main conversation, apart from Telegram's: every DM from the owner goes to one thread
 * while it is open; with none open it starts one at that DM channel, and the host learns it from onRoute.
 */
export function discordMainRule(main: () => string | undefined, unclaimed: (event: Event) => void): Rule {
  return {
    name: "discord-main",
    evaluate(event) {
      if (event.source !== DISCORD || event.type !== "discord.message" || event.threadId !== undefined || !isRecord(event.payload)) return "pass";
      const thread = main();
      if (thread !== undefined) return { route: { thread } };
      const channelId = event.payload["channelId"];
      if (typeof channelId !== "string") return "pass";
      unclaimed(event);
      return { route: { newThread: { interface: DISCORD, address: channelId } } };
    },
  };
}

export type DiscordDmOptions = { token: string; log: (message: string) => void };

/**
 * Discord DM chat with the application's owner over the Gateway (no library): only the owner's DMs become discord.message
 * events, and what a thread sends goes to the DM channel in its address. A reply to a question message answers that request.
 */
export function createDiscordDm(options: DiscordDmOptions): { iface: Interface; start(submit: Submit): Promise<void>; stop(): void } {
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
  /** Bot message id → the request it asked (request_input / request_decision), so a reply to it answers that request. */
  const asked = new Map<string, { id: string; kind: string; options: string[] }>();
  const typing = new Map<string, ReturnType<typeof setInterval>>();

  const sendTyping = (channel: string) => void rest("POST", `/channels/${channel}/typing`).catch(() => {});

  const iface: Interface = {
    name: DISCORD,
    describe: "디스코드 DM으로 사용자와 나누는 대화(텔레그램과 별개인 메인 대화)",
    addressOf(event) {
      return isRecord(event.payload) && typeof event.payload["channelId"] === "string" ? event.payload["channelId"] : undefined;
    },
    async deliver(event, ctx) {
      const channel = typeof ctx.address === "string" ? ctx.address : undefined;
      if (channel === undefined) throw new Error("discord: no DM channel address");
      const p = event.payload;
      // A reaction (the react tool) marks the user's message with an emoji; a pin has no Discord counterpart here.
      if (event.type === "reaction") {
        const id = isRecord(p) ? p["messageId"] : undefined;
        const emoji = isRecord(p) ? p["emoji"] : undefined;
        if ((typeof id !== "string" && typeof id !== "number") || typeof emoji !== "string") throw new Error(`discord: reaction ${event.id} without a messageId and emoji`);
        await rest("PUT", `/channels/${channel}/messages/${id}/reactions/${encodeURIComponent(emoji)}/@me`);
        return { where: `discord DM ${channel}` };
      }
      if (event.type === "pin") return { where: `discord DM ${channel}` };
      const text = typeof p === "string" ? p : isRecord(p) && typeof p["text"] === "string" ? p["text"] : JSON.stringify(p);
      const request = isRecord(p) && isRecord(p["request"]) && typeof p["request"]["id"] === "string" ? p["request"] : undefined;
      const opts = request && Array.isArray(request["options"]) ? request["options"].map(String) : [];
      const body = htmlToDiscord(text) + (opts.length > 0 ? `\n${opts.map((o, i) => `${i + 1}) ${o}`).join("\n")}\n(이 메시지에 답장으로 번호나 선택지를 보내 줘)` : request ? "\n(이 메시지에 답장으로 답해 줘)" : "");
      const ids: string[] = [];
      for (const part of chunks(body)) {
        const sent = (await rest("POST", `/channels/${channel}/messages`, { content: part, allowed_mentions: { parse: [] } })) as Json;
        if (typeof sent["id"] === "string") ids.push(sent["id"]);
      }
      const last = ids.at(-1);
      if (request && last !== undefined) asked.set(last, { id: request["id"] as string, kind: String(request["kind"] ?? "input"), options: opts });
      return { where: `discord DM ${channel}` };
    },
    composing(state, address) {
      if (typeof address !== "string") return;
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
    const ref = isRecord(m["message_reference"]) ? m["message_reference"]["message_id"] : undefined;
    const request = typeof ref === "string" ? asked.get(ref) : undefined;
    if (request !== undefined) {
      asked.delete(ref as string);
      if (request.kind === "decision") {
        const n = Number(text.trim());
        const choice = Number.isInteger(n) && n >= 1 && n <= request.options.length ? request.options[n - 1] : text.trim();
        submit(DISCORD, { type: "user.decision", payload: { requestId: request.id, choice } });
      } else submit(DISCORD, { type: "user.input", payload: { requestId: request.id, text } });
      return;
    }
    const attachments = Array.isArray(m["attachments"]) ? m["attachments"].filter(isRecord).map((a) => ({ url: a["url"], fileName: a["filename"], mimeType: a["content_type"] })) : [];
    submit(DISCORD, { type: "discord.message", payload: { channelId, userId: ownerId, messageId: m["id"], text, ...(attachments.length > 0 ? { attachments } : {}) } });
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

  return {
    iface,
    async start(submit) {
      const app = (await rest("GET", "/oauth2/applications/@me")) as Json;
      const owner = isRecord(app["owner"]) ? app["owner"]["id"] : undefined;
      if (typeof owner !== "string") throw new Error("discord: the application has no owner");
      ownerId = owner;
      const gateway = (await rest("GET", "/gateway/bot")) as Json;
      connect(submit, String(gateway["url"]));
    },
    stop() {
      stopped = true;
      clearInterval(heartbeat);
      for (const t of typing.values()) clearInterval(t);
      socket?.close();
    },
  };
}
