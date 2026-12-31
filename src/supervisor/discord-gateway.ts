import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { DiscordLine } from "./discord-line.ts";

const API = "https://discord.com/api/v10";
/** DIRECT_MESSAGES (1 << 12) | MESSAGE_CONTENT (1 << 15): the owner's DMs with their text. */
const INTENTS = (1 << 12) | (1 << 15);
/** What rhobot handles; the rest of the gateway's dispatches are not forwarded. */
const FORWARD = new Set(["MESSAGE_CREATE", "INTERACTION_CREATE"]);

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * One gateway dispatch for the child. ack: the interaction callback type the supervisor already sent (5 deferred reply for a
 * command, 6 deferred update for a button), so the child answers through the interaction webhook instead of the callback.
 */
export type DiscordFrame = { type: "discord"; t: string; d: unknown; ack?: 5 | 6 };

export type DiscordGatewayOptions = {
  token: string;
  /** Where the session (id, resume url, last seq) is kept, so a core restart resumes and Discord replays what it missed. */
  stateFile: string;
  log: (message: string) => void;
};

type Session = { id: string; url: string; seq: number | null };

/**
 * The Discord gateway, held by the supervisor rather than the rhobot child: a deploy switches children every few minutes, and
 * a connection inside the child dropped the owner's DMs and /rqq taps that came during the switch. Here it lives across
 * deploys; dispatches wait in line until the active child has them on disk. An interaction must be answered within 3
 * seconds, longer than a switch can take, so the owner's are acknowledged here (deferred) and the child answers later.
 */
export function startDiscordGateway(options: DiscordGatewayOptions): { line: DiscordLine; stop(): void } {
  const headers = { Authorization: `Bot ${options.token}`, "Content-Type": "application/json" };
  let stopped = false;
  let socket: WebSocket | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let ownerId: string | undefined;
  let session: Session | undefined = (() => {
    try {
      if (!existsSync(options.stateFile)) return undefined;
      const raw = JSON.parse(readFileSync(options.stateFile, "utf8")) as unknown;
      return isRecord(raw) && typeof raw["id"] === "string" && typeof raw["url"] === "string" ? { id: raw["id"], url: raw["url"], seq: typeof raw["seq"] === "number" ? raw["seq"] : null } : undefined;
    } catch {
      return undefined;
    }
  })();
  let seq: number | null = session?.seq ?? null;
  // The place a new process resumes from: before the first dispatch no child has on disk yet, so Discord replays it.
  const save = () => {
    try {
      const tmp = `${options.stateFile}.tmp`;
      writeFileSync(tmp, JSON.stringify(session === undefined ? {} : { ...session, seq: line.position(session.id, seq) }));
      renameSync(tmp, options.stateFile);
    } catch (error) {
      options.log(`discord gateway: saving the session failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const line = new DiscordLine(save);

  const ack = async (i: Json): Promise<5 | 6 | undefined> => {
    const user = isRecord(i["user"]) ? i["user"] : isRecord(i["member"]) && isRecord(i["member"]["user"]) ? i["member"]["user"] : undefined;
    // Only the owner's: anyone else's gets the child's own refusal, which only they see.
    if (ownerId === undefined || user?.["id"] !== ownerId || typeof i["id"] !== "string" || typeof i["token"] !== "string") return undefined;
    const type = i["type"] === 2 ? 5 : i["type"] === 3 ? 6 : undefined;
    if (type === undefined) return undefined;
    const res = await fetch(`${API}/interactions/${i["id"]}/${i["token"]}/callback`, { method: "POST", headers, body: JSON.stringify({ type }) }).catch((e: unknown) => e);
    if (res instanceof Response && res.ok) return type;
    const why = res instanceof Response ? `${res.status} ${(await res.text()).slice(0, 200)}` : String(res);
    // Acknowledged by the process before, and replayed: the child still answers through the webhook.
    if (/"code":\s*40060\b/.test(why)) return type;
    options.log(`discord gateway: acknowledging interaction ${i["id"]} failed: ${why}`);
    return undefined;
  };

  const connect = (url: string) => {
    const ws = new WebSocket(`${url}?v=10&encoding=json`);
    socket = ws;
    ws.addEventListener("message", (msg) => {
      const frame = JSON.parse(String(msg.data)) as { op: number; d: unknown; s: number | null; t: string | null };
      if (frame.s !== null) seq = frame.s;
      if (frame.op === 10 && isRecord(frame.d)) {
        clearInterval(heartbeat);
        heartbeat = setInterval(() => ws.send(JSON.stringify({ op: 1, d: seq })), Number(frame.d["heartbeat_interval"]));
        // A known session resumes: Discord replays the dispatches missed since seq. Otherwise a fresh identify.
        if (session !== undefined && seq !== null) ws.send(JSON.stringify({ op: 6, d: { token: options.token, session_id: session.id, seq } }));
        else ws.send(JSON.stringify({ op: 2, d: { token: options.token, intents: INTENTS, properties: { os: "darwin", browser: "rhobot", device: "rhobot" } } }));
      } else if (frame.op === 1) ws.send(JSON.stringify({ op: 1, d: seq }));
      else if (frame.op === 7 && !stopped) ws.close(4000);
      else if (frame.op === 9 && !stopped) {
        // Invalid session: d true may resume, false must identify anew.
        if (frame.d !== true) {
          session = undefined;
          seq = null;
          save();
        }
        ws.close(4000);
      } else if (frame.op === 0 && frame.t === "READY" && isRecord(frame.d)) {
        session = { id: String(frame.d["session_id"]), url: String(frame.d["resume_gateway_url"]), seq };
        save();
        options.log("discord gateway: connected");
      } else if (frame.op === 0 && frame.t === "RESUMED") options.log("discord gateway: resumed");
      else if (frame.op === 0 && frame.t !== null && FORWARD.has(frame.t)) {
        const hand = line.hold(session?.id, frame.s ?? seq ?? 0);
        save();
        if (frame.t === "INTERACTION_CREATE" && isRecord(frame.d)) {
          const d = frame.d;
          void ack(d).then((acked) => hand({ type: "discord", t: "INTERACTION_CREATE", d, ...(acked === undefined ? {} : { ack: acked }) }));
        } else hand({ type: "discord", t: frame.t, d: frame.d });
      }
    });
    ws.addEventListener("close", (e) => {
      clearInterval(heartbeat);
      if (stopped) return;
      // 4004 bad token, 4013/4014 intents not allowed: reconnecting cannot fix these.
      if ([4004, 4013, 4014].includes(e.code)) {
        options.log(`discord gateway: closed (${e.code}); check the bot token and enable Message Content Intent in the Developer Portal`);
        return;
      }
      options.log(`discord gateway: closed (${e.code}), reconnecting`);
      setTimeout(() => void open(), 5_000);
    });
  };

  const open = async () => {
    if (stopped) return;
    try {
      if (ownerId === undefined) {
        const app = (await (await fetch(`${API}/oauth2/applications/@me`, { headers })).json()) as unknown;
        const owner = isRecord(app) && isRecord(app["owner"]) ? app["owner"]["id"] : undefined;
        if (typeof owner === "string") ownerId = owner;
      }
      if (session !== undefined && seq !== null) return connect(session.url);
      const gateway = (await (await fetch(`${API}/gateway/bot`, { headers })).json()) as unknown;
      if (!isRecord(gateway) || typeof gateway["url"] !== "string") throw new Error(`no gateway url: ${JSON.stringify(gateway).slice(0, 200)}`);
      connect(gateway["url"]);
    } catch (error) {
      options.log(`discord gateway: connecting failed: ${error instanceof Error ? error.message : String(error)}; retrying in 30s`);
      setTimeout(() => void open(), 30_000);
    }
  };
  void open();

  return {
    line,
    stop() {
      stopped = true;
      clearInterval(heartbeat);
      save();
      // 4000: a non-1000 close keeps the session resumable for the next core.
      socket?.close(4000);
    },
  };
}
