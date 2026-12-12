import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { Event } from "../orchestrator/event.ts";
import type { Rule } from "../orchestrator/pipeline.ts";
import type { Interface, Submit } from "./interface.ts";

export const DISCORD = "DiscordDM";
const API = "https://discord.com/api/v10";
/** DIRECT_MESSAGES (1 << 12) | MESSAGE_CONTENT (1 << 15): the owner's DMs with their text. */
const INTENTS = (1 << 12) | (1 << 15);
const MAX_LEN = 2000;
/** /rqq: a quick question answered in its own one-shot thread. contexts [1]: only in DMs with the bot; integration_types [0]: guild install. */
const RQQ = {
  name: "rqq",
  description: "메인 대화와 따로, 한 번 답하고 끝나는 새 세션에 묻기",
  type: 1,
  options: [{ type: 3, name: "prompt", description: "물을 것", required: true }],
  contexts: [1],
  integration_types: [0],
};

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

/** A button label: Discord caps it at 80 characters. */
const label = (s: string): string => (s.length > 80 ? `${s.slice(0, 79)}…` : s);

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
      // /rqq: a one-shot question in a fresh thread at the same DM channel, apart from the main conversation.
      if (event.payload["oneShot"] === true) {
        const channelId = event.payload["channelId"];
        return typeof channelId === "string" ? { route: { newThread: { interface: DISCORD, address: channelId } } } : "pass";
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
export type DiscordDmOptions = { token: string; log: (message: string) => void; stateFile?: string };

type Asked = { id: string; kind: string; options: string[] };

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
      // A reaction (the react tool) marks the user's message with an emoji.
      if (event.type === "reaction") {
        const id = isRecord(p) ? p["messageId"] : undefined;
        const emoji = isRecord(p) ? p["emoji"] : undefined;
        // The id goes into the API path: only a snowflake, so no other value can steer the bot-token request elsewhere.
        if (!/^\d+$/.test(String(id)) || typeof emoji !== "string") throw new Error(`discord: reaction ${event.id} without a message snowflake and emoji`);
        await rest("PUT", `/channels/${channel}/messages/${String(id)}/reactions/${encodeURIComponent(emoji)}/@me`);
        return { where: `discord DM ${channel}` };
      }
      const text = typeof p === "string" ? p : isRecord(p) && typeof p["text"] === "string" ? p["text"] : JSON.stringify(p);
      const request = isRecord(p) && isRecord(p["request"]) && typeof p["request"]["id"] === "string" ? p["request"] : undefined;
      const opts = request && Array.isArray(request["options"]) ? request["options"].map(String) : [];
      // A decision's options become buttons (Discord allows 5 rows of 5); past that they stay a numbered list answered by reply.
      const asButtons = opts.length > 0 && opts.length <= 25;
      const hint = opts.length > 0
        ? (asButtons ? "" : `\n${opts.map((o, i) => `${i + 1}) ${o}`).join("\n")}\n(이 메시지에 답장으로 번호나 선택지를 보내 줘)`)
        : request ? "\n(이 메시지에 답장으로 답해 줘)" : "";
      const body = htmlToDiscord(text) + hint;
      const button = isRecord(p) && isRecord(p["button"]) && typeof p["button"]["text"] === "string" && typeof p["button"]["url"] === "string" && /^https?:\/\//.test(p["button"]["url"]) ? p["button"] : undefined;
      const rows: Json[] = [];
      if (asButtons) {
        for (let r = 0; r < opts.length; r += 5) {
          rows.push({ type: 1, components: opts.slice(r, r + 5).map((o, k) => ({ type: 2, style: r + k === 0 ? 1 : 2, label: label(o), custom_id: `decision:${r + k}` })) });
        }
      }
      if (button !== undefined) rows.push({ type: 1, components: [{ type: 2, style: 5, label: label(button["text"] as string), url: button["url"] }] });
      const parts = chunks(body);
      const ids: string[] = [];
      for (const [n, part] of parts.entries()) {
        const components = n === parts.length - 1 && rows.length > 0 ? { components: rows } : {};
        const sent = (await rest("POST", `/channels/${channel}/messages`, { content: part, allowed_mentions: { parse: [] }, ...components })) as Json;
        if (typeof sent["id"] === "string") ids.push(sent["id"]);
      }
      const last = ids.at(-1);
      if (request && last !== undefined) {
        asked.set(last, { id: request["id"] as string, kind: String(request["kind"] ?? "input"), options: opts });
        for (const old of [...asked.keys()].slice(0, Math.max(0, asked.size - 50))) asked.delete(old);
        saveAsked();
      }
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
    const pick = (options: string[]): string | undefined => {
      const t = text.trim();
      const n = /^\d+$/.test(t) ? Number(t) : NaN;
      return n >= 1 && n <= options.length ? options[n - 1] : options.find((o) => o === t);
    };
    // A reply to a question message answers it; a bare number or option text (no reply) answers the last question asked,
    // when that one is a decision (an older one may have been answered elsewhere, so only the last is guessed at).
    let key = typeof ref === "string" && asked.has(ref) ? ref : undefined;
    const lastAsked = [...asked.entries()].at(-1);
    if (key === undefined && ref === undefined && lastAsked !== undefined && lastAsked[1].kind === "decision" && pick(lastAsked[1].options) !== undefined) key = lastAsked[0];
    const request = key === undefined ? undefined : asked.get(key);
    if (key !== undefined && request !== undefined) {
      forget(key);
      if (request.kind === "decision") submit(DISCORD, { type: "user.decision", payload: { requestId: request.id, choice: pick(request.options) ?? text.trim() } });
      else submit(DISCORD, { type: "user.input", payload: { requestId: request.id, text } });
      return;
    }
    const attachments = Array.isArray(m["attachments"]) ? m["attachments"].filter(isRecord).map((a) => ({ url: a["url"], fileName: a["filename"], mimeType: a["content_type"] })) : [];
    submit(DISCORD, { type: "discord.message", payload: { channelId, userId: ownerId, messageId: m["id"], text, ...(attachments.length > 0 ? { attachments } : {}) } });
  };

  /** A slash command (only /rqq): the owner's becomes a one-shot discord.message; anyone else's is refused, seen only by them. */
  const onInteraction = (submit: Submit, i: Json) => {
    if ((i["type"] !== 2 && i["type"] !== 3) || typeof i["id"] !== "string" || typeof i["token"] !== "string") return;
    const user = isRecord(i["user"]) ? i["user"] : isRecord(i["member"]) && isRecord(i["member"]["user"]) ? i["member"]["user"] : undefined;
    const data = isRecord(i["data"]) ? i["data"] : {};
    const callback = (body: Json) =>
      rest("POST", `/interactions/${i["id"]}/${i["token"]}/callback`, body)
        .catch((e: unknown) => options.log(`discord: interaction reply failed: ${e instanceof Error ? e.message : String(e)}`));
    const reply = (content: string, ephemeral: boolean) => callback({ type: 4, data: { content, allowed_mentions: { parse: [] }, ...(ephemeral ? { flags: 64 } : {}) } });
    const channelId = typeof i["channel_id"] === "string" ? i["channel_id"] : isRecord(i["channel"]) && typeof i["channel"]["id"] === "string" ? i["channel"]["id"] : undefined;
    if (user?.["id"] !== ownerId || i["guild_id"] !== undefined || channelId === undefined) return void reply("이 봇은 주인만 쓸 수 있어.", true);
    // A decision button: answers the request its message asked, then the message shows the pick and loses its buttons.
    if (i["type"] === 3) {
      const message = isRecord(i["message"]) ? i["message"] : {};
      const messageId = typeof message["id"] === "string" ? message["id"] : "";
      const request = asked.get(messageId);
      const index = /^decision:(\d+)$/.exec(String(data["custom_id"] ?? ""))?.[1];
      const choice = request !== undefined && index !== undefined ? request.options[Number(index)] : undefined;
      if (request === undefined || choice === undefined) return void reply("이미 답했거나 지난 질문이야.", true);
      forget(messageId);
      submit(DISCORD, { type: "user.decision", payload: { requestId: request.id, choice } });
      const content = typeof message["content"] === "string" ? message["content"] : "";
      return void callback({ type: 7, data: { content: `${content}\n→ **${choice}**`.slice(0, MAX_LEN), components: [], allowed_mentions: { parse: [] } } });
    }
    if (data["name"] !== RQQ.name) return void reply("모르는 명령이야.", true);
    const option = Array.isArray(data["options"]) ? data["options"].filter(isRecord).find((o) => o["name"] === "prompt") : undefined;
    const text = typeof option?.["value"] === "string" ? option["value"] : "";
    void reply(`> ${text.split("\n").join("\n> ")}`, false);
    submit(DISCORD, { type: "discord.message", payload: { channelId, userId: ownerId, text, oneShot: true } });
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

  return {
    iface,
    async start(submit) {
      const app = (await rest("GET", "/oauth2/applications/@me")) as Json;
      const owner = isRecord(app["owner"]) ? app["owner"]["id"] : undefined;
      if (typeof owner !== "string") throw new Error("discord: the application has no owner");
      ownerId = owner;
      // The app's commands are only rhobot's, so a bulk overwrite keeps them exactly this list.
      if (typeof app["id"] === "string") {
        await rest("PUT", `/applications/${app["id"]}/commands`, [RQQ])
          .catch((e: unknown) => options.log(`discord: registering commands failed: ${e instanceof Error ? e.message : String(e)}`));
      }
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
