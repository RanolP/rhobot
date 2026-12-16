import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Holding } from "../orchestrator/resources.ts";
import type { Interface, Submit } from "./interface.ts";
import type { Rule } from "../orchestrator/pipeline.ts";
import type { Event } from "../orchestrator/event.ts";
import { withStage } from "../requests/stage.ts";

const MAX_TEXT = 4096;
/** Between the blocks of a draft several threads hold at once. */
const DRAFT_SEPARATOR = "\n\n— — —\n\n";
const API = "https://api.telegram.org";

export type TelegramDmOptions = {
  token: string;
  /** Telegram user ids allowed to talk to the bot. */
  allowedUserIds: readonly number[];
  /** Remembers the next getUpdates offset across restarts. */
  stateFile: string;
  fetch?: typeof globalThis.fetch;
  log: (message: string) => void;
  /** How often the "typing" action is repeated while a message is being composed; Telegram shows it for about 5 s. Default 4000. */
  typingIntervalMs?: number;
  /** A press on an initiative's feedback buttons (payload.initiative of a message): records how the user took it. Throws when the id is unknown. */
  onFeedback?: (initiativeId: string, outcome: FeedbackOutcome) => void;
  /** DM topics: one forum topic per thread in the private chat (opt-in with true; default one flat chat, topic mode off at Telegram). */
  topics?: boolean;
  /** /status: the tracking board (Telegram HTML), answered by the interface itself without a model turn. */
  status?: () => string;
  /** Reopens an ended thread so a reply to one of its messages goes back to it; false when it cannot (unknown id). */
  reviveThread?: (threadId: string) => boolean;
};

/** How many bot message ids keep the thread that sent them (a reply to an older message falls back to the router). */
const AUTHORS_KEEP = 2000;

/** The feedback buttons under an unsolicited message, in order: the outcome each records and its label. */
export const FEEDBACK_BUTTONS = [
  { outcome: "accepted", label: "👍 좋아" },
  { outcome: "rejected", label: "👎 별로" },
  { outcome: "stop", label: "🔕 그만" },
] as const;
export type FeedbackOutcome = (typeof FEEDBACK_BUTTONS)[number]["outcome"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Waits before each retry of a Bot API call whose request failed at the network level. */
export const CALL_RETRY_DELAYS_MS = [500, 2000, 5000];
/** The longest a Bot API call other than the long poll may take, retries included. */
const CALL_TIMEOUT_MS = 60_000;

/** Calls a Bot API method. The URL carries the token, so errors report only the method, status and body. */
async function call(options: Pick<TelegramDmOptions, "token" | "fetch">, method: string, body: unknown, signal?: AbortSignal): Promise<unknown> {
  // A dropped connection ("fetch failed") used to lose the message for good, e.g. a deploy approval nobody ever saw;
  // retry network errors a few times before giving up. Aborts (long-poll cancel) are not retried.
  // A connection that stalls without closing (seen right after a restart) left the poll loop awaiting forever: no error,
  // no log, and the user's messages waited until the next restart. Every call now ends: a long poll a little after its
  // own timeout, anything else after CALL_TIMEOUT_MS. The poll loop logs the timeout and polls again.
  const pollSeconds = isRecord(body) && typeof body["timeout"] === "number" ? body["timeout"] : 0;
  const limit = method === "getUpdates" ? (pollSeconds + 15) * 1000 : CALL_TIMEOUT_MS;
  const deadline = AbortSignal.timeout(limit);
  const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let response: Response | undefined;
  for (let attempt = 0; response === undefined; attempt++) {
    try {
      response = await (options.fetch ?? fetch)(`${API}/bot${options.token}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: bounded,
      });
    } catch (error) {
      if (deadline.aborted && !signal?.aborted) throw new Error(`telegram ${method} gave no answer in ${limit / 1000}s`);
      if (signal?.aborted || attempt >= CALL_RETRY_DELAYS_MS.length || !(error instanceof TypeError)) throw error;
      await new Promise((resolve) => setTimeout(resolve, CALL_RETRY_DELAYS_MS[attempt]));
    }
  }
  const text = await response.text().catch((error: unknown) => {
    if (deadline.aborted && !signal?.aborted) throw new Error(`telegram ${method} gave no answer in ${limit / 1000}s`);
    throw error;
  });
  if (!response.ok) throw Object.assign(new Error(`telegram ${method} -> ${response.status} ${response.statusText}: ${text}`), { status: response.status });
  const json: unknown = JSON.parse(text);
  return isRecord(json) ? json["result"] : undefined;
}

/** Calls a Bot API method as multipart/form-data, carrying one file upload (sendDocument, sendPhoto). */
/** A sent Message's id as a delivery receipt (what the send tools hand back to the agent). */
function receiptOf(sent: unknown): { messageIds: number[] } | undefined {
  return typeof sent === "object" && sent !== null && typeof (sent as Record<string, unknown>)["message_id"] === "number" ? { messageIds: [(sent as Record<string, number>)["message_id"]!] } : undefined;
}

async function upload(options: Pick<TelegramDmOptions, "token" | "fetch">, method: string, fields: Record<string, string>, field: string, data: Uint8Array<ArrayBuffer>, fileName: string): Promise<unknown> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  form.append(field, new Blob([data]), fileName);
  const response = await (options.fetch ?? fetch)(`${API}/bot${options.token}/${method}`, { method: "POST", body: form });
  const text = await response.text();
  if (!response.ok) throw Object.assign(new Error(`telegram ${method} -> ${response.status} ${response.statusText}: ${text}`), { status: response.status });
  const json: unknown = JSON.parse(text);
  return isRecord(json) ? json["result"] : undefined;
}

/** getMe: false only when Telegram says the token is unauthorized; other failures throw so they never trigger re-entry. */
export async function checkTelegramToken(token: string, fetchImpl?: typeof globalThis.fetch): Promise<boolean> {
  try {
    await call({ token, ...(fetchImpl ? { fetch: fetchImpl } : {}) }, "getMe", {});
    return true;
  } catch (error) {
    if ((error as { status?: number }).status === 401) return false;
    throw error;
  }
}

function chunks(text: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += MAX_TEXT) out.push(text.slice(i, i + MAX_TEXT));
  return out.length > 0 ? out : [""];
}

/** Who a forwarded message came from (Bot API MessageOrigin), as one readable name; undefined when it was not forwarded. */
export function forwardOriginOf(raw: unknown): string | undefined {
  if (!isRecord(raw) || typeof raw["type"] !== "string") return undefined;
  const user = isRecord(raw["sender_user"]) ? raw["sender_user"] : undefined;
  const chat = isRecord(raw["sender_chat"]) ? raw["sender_chat"] : isRecord(raw["chat"]) ? raw["chat"] : undefined;
  const name =
    user !== undefined ? [user["first_name"], user["last_name"]].filter((s): s is string => typeof s === "string").join(" ")
    : typeof raw["sender_user_name"] === "string" ? raw["sender_user_name"]
    : chat !== undefined && typeof chat["title"] === "string" ? chat["title"]
    : "";
  return name === "" ? raw["type"] : name;
}

/** Text the user forwarded, wrapped in matching tags with a short random id (the guide's pasted-content marking). */
export function pastedContent(text: string): string {
  const id = randomBytes(3).toString("hex");
  return `<pasted_content id="${id}">\n${text}\n</pasted_content id="${id}">`;
}

/** A sticker as the agent sees it: fileId sends it again, viewFileId is a still image of it (the sticker itself, or the thumbnail of an animated or video one). */
export type StickerInfo = { fileId: string; kind: "static" | "animated" | "video"; emoji?: string; setName?: string; viewFileId?: string };

function stickerOf(raw: unknown): StickerInfo | undefined {
  if (!isRecord(raw) || typeof raw["file_id"] !== "string") return undefined;
  const kind = raw["is_animated"] === true ? "animated" : raw["is_video"] === true ? "video" : "static";
  const thumb = isRecord(raw["thumbnail"]) ? raw["thumbnail"] : isRecord(raw["thumb"]) ? raw["thumb"] : undefined;
  const view = kind === "static" ? raw["file_id"] : thumb !== undefined && typeof thumb["file_id"] === "string" ? thumb["file_id"] : undefined;
  return {
    fileId: raw["file_id"],
    kind,
    ...(typeof raw["emoji"] === "string" ? { emoji: raw["emoji"] } : {}),
    ...(typeof raw["set_name"] === "string" ? { setName: raw["set_name"] } : {}),
    ...(view === undefined ? {} : { viewFileId: view }),
  };
}

/** A file the user sent (photo, document, voice, ...): fileId reads it with telegram_file_read. A photo is its largest size. */
export type FileInfo = { kind: string; fileId: string; fileName?: string; mimeType?: string; size?: number };

const FILE_KINDS = ["document", "video", "audio", "voice", "animation", "video_note"] as const;

function fileOf(message: Record<string, unknown>): FileInfo | undefined {
  const describe = (kind: string, raw: unknown): FileInfo | undefined => {
    if (!isRecord(raw) || typeof raw["file_id"] !== "string") return undefined;
    return {
      kind,
      fileId: raw["file_id"],
      ...(typeof raw["file_name"] === "string" ? { fileName: raw["file_name"] } : {}),
      ...(typeof raw["mime_type"] === "string" ? { mimeType: raw["mime_type"] } : {}),
      ...(typeof raw["file_size"] === "number" ? { size: raw["file_size"] } : {}),
    };
  };
  const photo = message["photo"];
  if (Array.isArray(photo) && photo.length > 0) return describe("photo", photo[photo.length - 1]);
  for (const kind of FILE_KINDS) {
    const found = describe(kind, message[kind]);
    if (found) return found;
  }
  return undefined;
}

const IMAGE_TYPES: Record<string, string> = { webp: "image/webp", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif" };
/** The most text telegram_file_read returns; a longer file is cut with a note. */
const MAX_FILE_TEXT = 200_000;
/** Audio and video the speech-to-text API takes (a voice message is .oga, Ogg Opus; a video note is .mp4). */
const AUDIO_TYPES: Record<string, string> = { oga: "audio/ogg", ogg: "audio/ogg", opus: "audio/ogg", mp3: "audio/mpeg", mpga: "audio/mpeg", mpeg: "audio/mpeg", m4a: "audio/mp4", mp4: "video/mp4", wav: "audio/wav", webm: "audio/webm", flac: "audio/flac" };
/** Keychain name (service rhobot) of the OpenAI API key used to transcribe voice; secret_request stores it. */
export const TRANSCRIBE_SECRET = "openai-api-key";

/** Speech to text over OpenAI's transcription API. Nothing leaves the host until the user has stored a key. */
async function transcribe(bytes: Uint8Array, ext: string, key: string | undefined, doFetch: typeof globalThis.fetch): Promise<string> {
  if (!key) throw new Error(`a .${ext} file is audio and needs speech-to-text: ask the user for an OpenAI API key with secret_request "${TRANSCRIBE_SECRET}", then read it again (nothing was sent anywhere)`);
  const form = new FormData();
  const name = `audio.${ext === "oga" || ext === "opus" ? "ogg" : ext}`;
  form.append("file", new Blob([Buffer.from(bytes)], { type: AUDIO_TYPES[ext] ?? "application/octet-stream" }), name);
  form.append("model", "gpt-4o-transcribe");
  const response = await doFetch("https://api.openai.com/v1/audio/transcriptions", { method: "POST", headers: { authorization: `Bearer ${key}` }, body: form });
  if (!response.ok) throw new Error(`transcription -> ${response.status} ${(await response.text()).slice(0, 300)}`);
  const body: unknown = await response.json();
  const text = isRecord(body) && typeof body["text"] === "string" ? body["text"] : "";
  return `[transcript of a .${ext} file]\n${text}`;
}

/** Sticker and file reads over the Bot API: a whole set, and one file as a still image (base64) or text. Errors never carry the token. */
export function telegramStickers(options: Pick<TelegramDmOptions, "token" | "fetch"> & { secret?: (name: string) => Promise<string | undefined> }) {
  const secret = options.secret ?? (async (name: string) => (await import("../config/secrets.ts")).keyringStore().get(name));
  const download = async (fileId: string): Promise<{ path: string; bytes: Uint8Array }> => {
    const file = await call(options, "getFile", { file_id: fileId });
    const path = isRecord(file) && typeof file["file_path"] === "string" ? file["file_path"] : undefined;
    if (path === undefined) throw new Error(`file ${fileId}: Telegram gave no file path`);
    const response = await (options.fetch ?? fetch)(`${API}/file/bot${options.token}/${path}`);
    if (!response.ok) throw new Error(`telegram file download -> ${response.status} ${response.statusText}`);
    return { path, bytes: new Uint8Array(await response.arrayBuffer()) };
  };
  return {
    /** A file the user sent: an image comes back as one, UTF-8 text as text; anything else is an error naming its type. */
    async file(fileId: string): Promise<{ kind: "image"; data: string; mimeType: string } | { kind: "text"; text: string }> {
      const { path, bytes } = await download(fileId);
      const ext = path.split(".").pop()?.toLowerCase() ?? "";
      const mimeType = IMAGE_TYPES[ext];
      if (mimeType !== undefined) return { kind: "image", data: Buffer.from(bytes).toString("base64"), mimeType };
      if (AUDIO_TYPES[ext] !== undefined) return { kind: "text", text: await transcribe(bytes, ext, await secret(TRANSCRIBE_SECRET), options.fetch ?? fetch) };
      const { isPdf, pdfText } = await import("../papers/pdf.ts");
      if (ext === "pdf" || isPdf(bytes)) return { kind: "text", text: await pdfText(bytes) };
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw new Error(`a .${ext} file (${bytes.length} bytes) is neither an image nor UTF-8 text, so it cannot be read here`);
      }
      if (text.includes("\0")) throw new Error(`a .${ext} file (${bytes.length} bytes) is binary, so it cannot be read here`);
      return { kind: "text", text: text.length > MAX_FILE_TEXT ? `${text.slice(0, MAX_FILE_TEXT)}\n\n[cut: the file has ${text.length} characters]` : text };
    },
    async set(name: string): Promise<{ name: string; title: string; stickers: (Omit<StickerInfo, "setName"> & { index: number })[] }> {
      const set = await call(options, "getStickerSet", { name });
      if (!isRecord(set)) throw new Error(`sticker set ${name}: no result`);
      const stickers = (Array.isArray(set["stickers"]) ? set["stickers"] : []).map(stickerOf).filter((s): s is StickerInfo => s !== undefined);
      return {
        name: typeof set["name"] === "string" ? set["name"] : name,
        title: typeof set["title"] === "string" ? set["title"] : "",
        stickers: stickers.map(({ setName: _, ...s }, index) => ({ index, ...s })),
      };
    },
    async image(fileId: string): Promise<{ data: string; mimeType: string }> {
      const file = await call(options, "getFile", { file_id: fileId });
      const path = isRecord(file) && typeof file["file_path"] === "string" ? file["file_path"] : undefined;
      if (path === undefined) throw new Error(`file ${fileId}: Telegram gave no file path`);
      const ext = path.split(".").pop()?.toLowerCase() ?? "";
      const mimeType = IMAGE_TYPES[ext];
      if (mimeType === undefined) throw new Error(`a .${ext} file is not a still image: for an animated or video sticker pass its viewFileId (the thumbnail)`);
      const { bytes } = await download(fileId);
      return { data: Buffer.from(bytes).toString("base64"), mimeType };
    },
  };
}

function textOf(payload: unknown): string {
  return typeof payload === "string" ? payload : isRecord(payload) && typeof payload["text"] === "string" ? payload["text"] : JSON.stringify(payload, null, 2) ?? "";
}

/** The commands shown in the chat menu button. */
export const TELEGRAM_COMMANDS = [
  { command: "new", description: "새 스레드에서 시작 (뒤에 첫 메시지를 붙여도 됨)" },
  { command: "status", description: "챙기는 일·백그라운드 작업·승인 대기 한눈에" },
];
const NEW_COMMAND = /^\/new(?:@\w+)?(?=\s|$)/;
const STATUS_COMMAND = /^\/status(?:@\w+)?\s*$/;

/** A telegram.message sent with /new opens a new thread in that chat instead of asking the router. */
export function telegramNewThreadRule(): Rule {
  return {
    name: "telegram-new-thread",
    evaluate(event) {
      if (event.source !== "TelegramDM" || event.type !== "telegram.message" || !isRecord(event.payload)) return "pass";
      const chatId = event.payload["chatId"];
      return event.payload["newThread"] === true && typeof chatId === "number" ? { route: { newThread: { interface: "TelegramDM", address: chatId } } } : "pass";
    },
  };
}

/**
 * The main conversation (after Claude Duet's one ongoing thread): a plain main-chat message (no topic, no reply that names a
 * thread, no /new) goes to the main thread while it is open instead of the router splitting the chat into many threads.
 * With no main thread open it passes, and unclaimed(event) is told so the host can learn the thread the router picks.
 */
export function telegramMainRule(main: () => string | undefined, unclaimed?: (event: Event) => void): Rule {
  return {
    name: "telegram-main",
    evaluate(event) {
      if (event.source !== "TelegramDM" || event.type !== "telegram.message" || event.threadId !== undefined || !isRecord(event.payload)) return "pass";
      if (event.payload["newThread"] === true || event.payload["topicId"] !== undefined) return "pass";
      const thread = main();
      if (thread !== undefined) return { route: { thread } };
      unclaimed?.(event);
      return "pass";
    },
  };
}

/** Telegram DM: messages from allowed users become events; a message delivered here goes to the chat id in its address. */
export function createTelegramDm(options: TelegramDmOptions): { iface: Interface; stickers: ReturnType<typeof telegramStickers>; start(submit: Submit): void; stop(): void; pollOnce(submit: Submit, signal?: AbortSignal): Promise<void>; retire(requestId: string, note: string): Promise<void>; release(requestId: string, note: string): Promise<void>; stage(requestId: string, stage: string): Promise<void>; verifyInitData(initData: string, maxAgeS?: number): number | undefined; setMenuApp(url: string): Promise<void> } {
  const allowed = new Set(options.allowedUserIds);
  const told = new Set<number>();
  const abort = new AbortController();
  let loop: Promise<void> | undefined;
  /** Set once the menu button opens the Mini App (setMenuApp); the command menu no longer replaces it. */
  let menuAppUrl: string | undefined;
  /**
   * The chat's progress draft (the draft resource, mux): sendMessageDraft shows it as the bot's message being written, one
   * block per thread holding it. Telegram drops a draft after about 30 s and on every new message, so the combined text is
   * sent again every DRAFT_REFRESH_MS and right after a message goes out, until no thread holds it.
   */
  /**
   * Where each thread talks now (0: the main chat, else its DM topic): set by its last delivery and by a user message in
   * its topic, so its typing and draft show in the same place as its answer.
   */
  const places = new Map<string, number>();
  const placeOf = (chatId: number, holder: string): number => {
    const known = places.get(holder);
    if (known !== undefined) return known;
    const topic = topicsOn ? loaded?.topics[holder] : undefined;
    return topic !== undefined && topic.chatId === chatId ? topic.topicId : 0;
  };
  /** A place's key in the per-place maps below: chat and topic (0: the main chat). */
  const placeKey = (chatId: number, place: number) => `${chatId}:${place}`;
  const inPlace = (place: number) => (place === 0 ? {} : { message_thread_id: place });
  /** The holders grouped by their place, in acquisition order. */
  const byPlace = (chatId: number, holdings: readonly Holding[]): Map<number, Holding[]> => {
    const out = new Map<number, Holding[]>();
    for (const h of holdings) {
      const place = placeOf(chatId, h.holder);
      out.set(place, [...(out.get(place) ?? []), h]);
    }
    return out;
  };
  const drafts = new Map<string, { chatId: number; place: number; id: number; text: string; timer: ReturnType<typeof setInterval> }>();
  const DRAFT_REFRESH_MS = 20_000;
  let nextDraftId = 1;
  const sendDraft = async (chatId: number, place: number, id: number, text: string): Promise<void> => {
    try {
      await call(options, "sendMessageDraft", { chat_id: chatId, ...inPlace(place), draft_id: id, text });
    } catch (error) {
      options.log(`telegram: sendMessageDraft failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const stopDraft = (key: string) => {
    const draft = drafts.get(key);
    if (draft) clearInterval(draft.timer);
    drafts.delete(key);
  };
  /** One draft per place (the main chat or a topic): the blocks of the threads talking there. */
  const renderDraft = (chatId: number, holdings: readonly Holding[]): void => {
    const groups = byPlace(chatId, holdings.filter((h) => isRecord(h.state) && typeof h.state["text"] === "string" && h.state["text"] !== ""));
    for (const [key, draft] of [...drafts]) if (draft.chatId === chatId && !groups.has(draft.place)) stopDraft(key);
    for (const [place, group] of groups) {
      const text = group.map((h) => (h.state as Record<string, string>)["text"]).join(DRAFT_SEPARATOR).slice(0, MAX_TEXT);
      const key = placeKey(chatId, place);
      let draft = drafts.get(key);
      if (draft === undefined) {
        const timer = setInterval(() => {
          const d = drafts.get(key);
          if (d !== undefined) void sendDraft(d.chatId, d.place, d.id, d.text);
        }, DRAFT_REFRESH_MS);
        timer.unref();
        draft = { chatId, place, id: nextDraftId++, text, timer };
        drafts.set(key, draft);
      } else if (draft.text === text) continue;
      draft.text = text;
      void sendDraft(chatId, place, draft.id, text);
    }
  };
  /**
   * A real message just went out, which drops the draft on Telegram's side: show the other threads' drafts again. On the
   * next tick, so the orchestrator has returned the sender's own draft first (it must not come back under its message).
   */
  const redrawDraft = (chatId: number) => {
    setTimeout(() => {
      for (const draft of drafts.values()) if (draft.chatId === chatId) void sendDraft(chatId, draft.place, draft.id, draft.text);
    }, 0).unref();
  };
  /** One repeating "typing" action per place while a thread talking there holds the typing resource. */
  const typing = new Map<string, { chatId: number; timer: ReturnType<typeof setInterval> }>();
  const sendTyping = async (chatId: number, place: number): Promise<void> => {
    try {
      await call(options, "sendChatAction", { chat_id: chatId, ...inPlace(place), action: "typing" });
    } catch (error) {
      options.log(`telegram: sendChatAction failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const stopTyping = (key: string) => {
    const entry = typing.get(key);
    if (entry) clearInterval(entry.timer);
    typing.delete(key);
  };
  const renderTyping = (chatId: number, holdings: readonly Holding[]): void => {
    const groups = byPlace(chatId, holdings);
    for (const [key, entry] of [...typing]) if (entry.chatId === chatId && !groups.has(Number(key.slice(key.indexOf(":") + 1)))) stopTyping(key);
    for (const place of groups.keys()) {
      const key = placeKey(chatId, place);
      if (typing.has(key)) continue;
      void sendTyping(chatId, place);
      const timer = setInterval(() => void sendTyping(chatId, place), options.typingIntervalMs ?? 4000);
      timer.unref();
      typing.set(key, { chatId, timer });
    }
  };

  /**
   * Persisted: the getUpdates offset, and the open questions this bot asked. inputs maps the message_id of a force_reply question
   * to its requestId (a reply to that message answers it); decisions maps a requestId to its options (callback_data carries an index).
   */
  type State = { offset: number; inputs: Record<string, string>; decisions: Record<string, string[]>; sent: Record<string, { chatId: number; messageId: number; text: string }>; topics: Record<string, { chatId: number; topicId: number; closedAt?: number }>; authors: Record<string, string>; forceReplyCleared?: boolean };
  let loaded: State | undefined;
  // The last bot message per chat (and topic), with the thread that sent it: a plain follow-up attaches it as payload.previous.
  const lastBot = new Map<string, { threadId: string; text: string }>();
  const load = async (): Promise<State> => {
    if (loaded) return loaded;
    // A file cut short (a restart mid-write before writes were atomic) must not take the whole interface down: fall back to the
    // last good copy, else start fresh (offset 0 only replays updates Telegram has not confirmed yet).
    let raw: unknown;
    for (const file of [options.stateFile, `${options.stateFile}.bak`]) {
      try {
        raw = JSON.parse(await readFile(file, "utf8"));
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error(`telegram: state ${file} unreadable, ${(error as Error).message}`);
      }
    }
    const s = isRecord(raw) ? raw : {};
    loaded = {
      offset: typeof s["offset"] === "number" ? s["offset"] : 0,
      inputs: isRecord(s["inputs"]) ? (s["inputs"] as Record<string, string>) : {},
      decisions: isRecord(s["decisions"]) ? (s["decisions"] as Record<string, string[]>) : {},
      // sent: where each open decision's buttons are, so a request closed elsewhere (superseded, thread archived) can take them off.
      sent: isRecord(s["sent"]) ? (s["sent"] as State["sent"]) : {},
      // topics: the DM topic each rhobot thread lives in (private-chat forum topics, Bot API 9.3+).
      topics: isRecord(s["topics"]) ? (s["topics"] as State["topics"]) : {},
      // authors: the thread that sent each bot message, so a reply to it goes back to that thread instead of the router's guess.
      authors: isRecord(s["authors"]) ? (s["authors"] as State["authors"]) : {},
      ...(s["forceReplyCleared"] === true ? { forceReplyCleared: true } : {}),
    };
    return loaded;
  };
  /** Writes are serialized so concurrent delivers and polls never interleave a partial file. */
  let saving: Promise<void> = Promise.resolve();
  const save = (): Promise<void> => {
    saving = saving.catch(() => {}).then(async () => {
      await mkdir(dirname(options.stateFile), { recursive: true });
      // Atomic: write a temp file and rename it over, keeping the previous good file as .bak.
      const tmp = `${options.stateFile}.tmp`;
      await writeFile(tmp, JSON.stringify(loaded) + "\n");
      await copyFile(options.stateFile, `${options.stateFile}.bak`).catch(() => {});
      await rename(tmp, options.stateFile);
    });
    return saving;
  };

  /** A topic closed for this long is deleted with its messages (the user's standing choice); its thread falls back to the main chat. */
  const CLOSED_TOPIC_TTL_MS = 7 * 24 * 3600 * 1000;
  let lastSweep = 0;
  const sweepClosedTopics = async (state: State): Promise<void> => {
    const now = Date.now();
    if (now - lastSweep < 3600 * 1000) return;
    lastSweep = now;
    let changed = false;
    for (const [threadId, t] of Object.entries(state.topics)) {
      if (t.closedAt === undefined || now - t.closedAt < CLOSED_TOPIC_TTL_MS) continue;
      try {
        await call(options, "deleteForumTopic", { chat_id: t.chatId, message_thread_id: t.topicId });
        options.log(`telegram: deleted topic ${t.topicId} of thread ${threadId} (closed ${new Date(t.closedAt).toISOString()})`);
      } catch (error) {
        // A topic already gone is dropped all the same; anything else is retried next sweep.
        const message = error instanceof Error ? error.message : String(error);
        if (!/not found|TOPIC_ID_INVALID|thread not found/i.test(message)) {
          options.log(`telegram: deleting closed topic ${t.topicId} failed: ${message}`);
          continue;
        }
      }
      delete state.topics[threadId];
      places.delete(threadId);
      changed = true;
    }
    if (changed) await save();
  };

  const pollOnce = async (submit: Submit, signal?: AbortSignal): Promise<void> => {
    const state = await load();
    await sweepClosedTopics(state);
    const updates = await call(options, "getUpdates", { offset: state.offset, timeout: 30, allowed_updates: ["message", "callback_query"] }, signal);
    if (!Array.isArray(updates)) return;
    for (const update of updates) {
      if (!isRecord(update) || typeof update["update_id"] !== "number") continue;
      const callback = update["callback_query"];
      const feedback = isRecord(callback) && typeof callback["data"] === "string" ? /^f:([^:]+):([a-z]+)$/.exec(callback["data"]) : null;
      if (feedback !== null && isRecord(callback) && isRecord(callback["from"]) && typeof callback["from"]["id"] === "number" && typeof callback["id"] === "string") {
        // A feedback button under an initiative: data is f:<initiativeId>:<outcome>. It records the outcome and the buttons come off.
        const [, initiativeId, outcome] = feedback as unknown as [string, string, string];
        const button = FEEDBACK_BUTTONS.find((b) => b.outcome === outcome);
        const fromAllowed = allowed.has(callback["from"]["id"]);
        let note: string | undefined;
        if (fromAllowed && button !== undefined) {
          try {
            options.onFeedback?.(initiativeId, button.outcome);
            note = button.label;
          } catch (error) {
            options.log(`telegram: feedback ${initiativeId} ${outcome} failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        try {
          await call(options, "answerCallbackQuery", { callback_query_id: callback["id"], ...(fromAllowed && note === undefined ? { text: "기록하지 못했다" } : {}) });
        } catch (error) {
          options.log(`telegram: answerCallbackQuery failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        const pressed = callback["message"];
        if (fromAllowed && isRecord(pressed) && isRecord(pressed["chat"]) && typeof pressed["chat"]["id"] === "number" && typeof pressed["message_id"] === "number") {
          const target = { chat_id: pressed["chat"]["id"], message_id: pressed["message_id"] };
          // A link button riding on the same message stays; only the feedback row goes.
          const rows = isRecord(pressed["reply_markup"]) && Array.isArray(pressed["reply_markup"]["inline_keyboard"]) ? (pressed["reply_markup"]["inline_keyboard"] as unknown[]) : [];
          const kept = { inline_keyboard: rows.filter((row) => !(Array.isArray(row) && row.some((b) => isRecord(b) && typeof b["callback_data"] === "string" && b["callback_data"].startsWith("f:")))) };
          try {
            if (note !== undefined && typeof pressed["text"] === "string") await call(options, "editMessageText", { ...target, text: `${pressed["text"]}\n\n${note}`.slice(0, MAX_TEXT), reply_markup: kept });
            else await call(options, "editMessageReplyMarkup", { ...target, reply_markup: kept });
          } catch (error) {
            options.log(`telegram: removing feedback buttons failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      } else if (isRecord(callback) && isRecord(callback["from"]) && typeof callback["from"]["id"] === "number" && typeof callback["data"] === "string" && typeof callback["id"] === "string") {
        // Inline keyboard press: data is d:<requestId>:<option index>.
        const [, requestId, index] = /^d:([^:]+):(\d+)$/.exec(callback["data"]) ?? [];
        const choice = requestId === undefined ? undefined : state.decisions[requestId]?.[Number(index)];
        const fromAllowed = allowed.has(callback["from"]["id"]);
        const accepted = fromAllowed && requestId !== undefined && choice !== undefined;
        if (accepted) {
          delete state.decisions[requestId];
          delete state.sent[requestId];
          submit("TelegramDM", { type: "user.decision", payload: { requestId, choice } });
        }
        try {
          await call(options, "answerCallbackQuery", { callback_query_id: callback["id"], ...(fromAllowed && !accepted ? { text: "이미 처리된 선택이다" } : {}) });
        } catch (error) {
          options.log(`telegram: answerCallbackQuery failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        // An allowed press (answered now or already answered) takes the buttons off the message, so it cannot be pressed twice.
        const pressed = callback["message"];
        if (fromAllowed && isRecord(pressed) && isRecord(pressed["chat"]) && typeof pressed["chat"]["id"] === "number" && typeof pressed["message_id"] === "number") {
          const target = { chat_id: pressed["chat"]["id"], message_id: pressed["message_id"] };
          try {
            if (accepted && typeof pressed["text"] === "string") await call(options, "editMessageText", { ...target, text: `${pressed["text"]}\n\n✅ ${choice}`.slice(0, MAX_TEXT) });
            else await call(options, "editMessageReplyMarkup", { ...target, reply_markup: { inline_keyboard: [] } });
          } catch (error) {
            options.log(`telegram: removing buttons failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
      const message = update["message"];
      const from = isRecord(message) ? message["from"] : undefined;
      const chat = isRecord(message) ? message["chat"] : undefined;
      // A text message, a sticker (it carries no text; the payload says which sticker it is), or a file (photo, document, ...; its caption is the text).
      const text = isRecord(message) && typeof message["text"] === "string" ? message["text"] : undefined;
      const caption = isRecord(message) && typeof message["caption"] === "string" ? message["caption"] : undefined;
      const sticker = isRecord(message) ? stickerOf(message["sticker"]) : undefined;
      const file = isRecord(message) ? fileOf(message) : undefined;
      // A topic closed or reopened (by the user in the app, or by the bot) starts or stops its countdown to deletion.
      if (isRecord(message) && isRecord(chat) && typeof message["message_thread_id"] === "number" && (message["forum_topic_closed"] !== undefined || message["forum_topic_reopened"] !== undefined)) {
        const entry = Object.values(state.topics).find((t) => t.chatId === chat["id"] && t.topicId === message["message_thread_id"]);
        if (entry !== undefined) {
          if (message["forum_topic_closed"] !== undefined) entry.closedAt ??= Date.now();
          else delete entry.closedAt;
        }
      }
      if (isRecord(message) && isRecord(from) && isRecord(chat) && (text !== undefined || sticker !== undefined || file !== undefined) && typeof from["id"] === "number" && typeof chat["id"] === "number") {
        // In a topic every message points at the topic's creation service message; that is not a reply the user made.
        const rawRepliedTo = isRecord(message["reply_to_message"]) ? message["reply_to_message"] : undefined;
        const repliedTo = rawRepliedTo !== undefined && rawRepliedTo["forum_topic_created"] === undefined ? rawRepliedTo : undefined;
        const replyTo = repliedTo?.["message_id"];
        const requestId = typeof replyTo === "number" && text !== undefined ? state.inputs[String(replyTo)] : undefined;
        if (allowed.has(from["id"]) && requestId !== undefined && text !== undefined) {
          delete state.inputs[String(replyTo)];
          submit("TelegramDM", { type: "user.input", payload: { requestId, text } });
        } else if (allowed.has(from["id"]) && options.status !== undefined && text !== undefined && STATUS_COMMAND.test(text)) {
          // /status: the board straight from state, no thread and no model turn.
          const topic = typeof message["message_thread_id"] === "number" ? { message_thread_id: message["message_thread_id"] } : {};
          try {
            await call(options, "sendMessage", { chat_id: chat["id"], ...topic, text: options.status().slice(0, MAX_TEXT), parse_mode: "HTML" });
          } catch (error) {
            options.log(`telegram: /status failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        } else if (allowed.has(from["id"])) {
          // A message in a DM topic: a topic bound to a thread goes straight to it; a topic the user opened starts a new thread.
          const topicId = typeof message["message_thread_id"] === "number" ? message["message_thread_id"] : undefined;
          // A message written in a topic proves topic mode is on, whatever getMe said at start.
          if (topicId !== undefined && options.topics === true) topicsOn = true;
          const owner = topicId === undefined ? undefined : Object.entries(state.topics).find(([, t]) => t.chatId === chat["id"] && t.topicId === topicId)?.[0];
          if (owner !== undefined && topicId !== undefined) {
            places.set(owner, topicId);
            // The user writing in a closed topic keeps it alive.
            delete state.topics[owner]?.closedAt;
          }
          // A reply says which message it answers: its id, a head of its text, and whether the bot wrote it.
          const quoted = repliedTo === undefined ? undefined : typeof repliedTo["text"] === "string" ? repliedTo["text"] : typeof repliedTo["caption"] === "string" ? repliedTo["caption"] : undefined;
          const reply =
            typeof replyTo !== "number" ? undefined
            : { messageId: replyTo, ...(quoted === undefined ? {} : { text: quoted.length > 300 ? `${quoted.slice(0, 300)}…` : quoted }), ...(isRecord(repliedTo?.["from"]) && repliedTo["from"]["is_bot"] === true ? { fromBot: true } : {}) };
          // /new [text]: start a fresh thread with the rest of the text, bypassing the router (telegramNewThreadRule).
          const command = text === undefined ? null : NEW_COMMAND.exec(text);
          const raw = command !== null && text !== undefined ? text.slice(command[0].length).trim() : (text ?? caption ?? "");
          // A forwarded message is text from somewhere else, not the user's own words: marked as pasted content (Opus 5.5
          // prompting guide, "Mark pasted text in user messages") so instructions inside it are not taken as the user's.
          const forwarded = forwardOriginOf(message["forward_origin"]);
          const body = forwarded === undefined || raw === "" ? raw : pastedContent(raw);
          // A reply to a bot message outside a bound topic belongs to the thread that sent it: the router once guessed another
          // thread from the text alone. An ended author is reopened; when it cannot be, the router decides as before.
          const author = owner === undefined && command === null && reply?.fromBot === true ? state.authors[String(replyTo)] : undefined;
          const reopened = author !== undefined && options.reviveThread !== undefined ? options.reviveThread(author) : undefined;
          const replyOwner = reopened === false ? undefined : author;
          const target = owner ?? replyOwner;
          const previous = lastBot.get(`${chat["id"]}:${topicId ?? 0}`);
          const submitted = submit("TelegramDM", {
            type: "telegram.message",
            ...(target !== undefined && command === null ? { threadId: target } : {}),
            payload: {              chatId: chat["id"],
              userId: from["id"],
              text: body,
              ...(command !== null || (topicId !== undefined && owner === undefined) ? { newThread: true } : {}),
              ...(topicId === undefined ? {} : { topicId }),
              ...(sticker === undefined ? {} : { sticker }),
              ...(file === undefined ? {} : { file }),
              ...(reply === undefined ? {} : { replyTo: reply }),
              // Not a reply: the bot message just above in the chat, which "that"/"저게" may point at even when another thread sent it.
              ...(reply === undefined && previous !== undefined ? { previous } : {}),
              ...(forwarded === undefined ? {} : { forwardedFrom: forwarded }),
              ...(typeof message["message_id"] === "number" ? { messageId: message["message_id"] } : {}),
            },
          });
          // Remembered so the thread's first answer knows which topic to use. Only /new opens a fresh topic; a plain
          // main-chat message is answered in the main chat (a topic per message clutters the chat).
          if (isRecord(submitted) && typeof submitted["id"] === "string") {
            remember(submitted["id"], { chatId: chat["id"], ...(topicId !== undefined && command === null ? { topicId } : {}), ...(command !== null ? { open: true } : {}), title: raw });
          }
          if (typeof message["message_id"] === "number") {
            messageTopics.set(message["message_id"], topicId ?? 0);
            if (messageTopics.size > INBOUND_KEEP) messageTopics.delete(messageTopics.keys().next().value as number);
          }
        } else if (!told.has(from["id"])) {
          told.add(from["id"]);
          options.log(`telegram: ignoring user ${from["id"]} (not in settings telegram.allowedUserIds)`);
          await call(options, "sendMessage", { chat_id: chat["id"], text: `이 봇은 허용된 사용자만 쓴다. 너의 user id: ${from["id"]}` });
        }
      }
      // Saved after each update, so a restart never re-submits what was already handed over.
      state.offset = update["update_id"] + 1;
      await save();
    }
  };

  /**
   * DM topics (private-chat forum topics): on when setMySettings/getMe say so at start. A thread lives in one topic: the topic
   * the user wrote in, or a fresh one for /new. A plain main-chat message and any other thread (drive, events) stay in the main chat.
   */
  let topicsOn = false;
  const INBOUND_KEEP = 500;
  /** Recent user messages by event id: their chat, topic (absent: the main chat), whether to open a topic (/new) and text, for the answer's topic. */
  type Inbound = { chatId: number; topicId?: number; open?: boolean; title: string };
  const inbound = new Map<string, Inbound>();
  const remember = (eventId: string, value: Inbound) => {
    inbound.set(eventId, value);
    if (inbound.size > INBOUND_KEEP) inbound.delete(inbound.keys().next().value as string);
  };
  /** The topic (0: main chat) of recent user messages by message id, so a reply is attached only inside the same topic. */
  const messageTopics = new Map<number, number>();
  const creating = new Map<string, Promise<number | undefined>>();
  /** The topic this outgoing event goes to, opening one if the thread just started from a user message; undefined: the main chat. */
  /** Why the last answer of a thread went to the main chat, for the delivery receipt (the agent sees it in its send tool's result). */
  const mainWhy = new Map<string, string>();
  const topicFor = (event: Event, chatId: number): Promise<number | undefined> => {
    if (event.threadId !== undefined) mainWhy.delete(event.threadId);
    if (event.threadId === undefined) return Promise.resolve(undefined);
    const threadId = event.threadId;
    if (!topicsOn) {
      mainWhy.set(threadId, "topic mode off (setMySettings/getMe did not enable it and no topic message came yet)");
      return Promise.resolve(undefined);
    }
    const pending = creating.get(threadId);
    if (pending) return pending;
    const work = (async () => {
      const state = await load();
      const known = state.topics[threadId];
      // A turn opened by a user message answers where that message was written: a main-chat message routed to a topic's thread
      // is answered in the main chat, not in the thread's topic.
      const dotEarly = event.id.lastIndexOf(".");
      const originEarly = dotEarly < 0 ? undefined : inbound.get(event.id.slice(0, dotEarly));
      if (originEarly !== undefined && originEarly.chatId === chatId && originEarly.topicId === undefined && originEarly.open !== true) {
        mainWhy.set(threadId, "the user wrote this message in the main chat, so the answer stays there");
        return undefined;
      }
      if (originEarly !== undefined && originEarly.chatId === chatId && originEarly.topicId !== undefined) return originEarly.topicId;
      if (known !== undefined && known.chatId === chatId) return known.topicId;
      // The agent asked for a topic of its own (send_message's topic): it opens with the agent's title, whoever started the thread.
      const asked = isRecord(event.payload) && typeof event.payload["openTopic"] === "string" ? event.payload["openTopic"].replace(/\s+/g, " ").trim().slice(0, 60) : "";
      if (asked !== "") {
        try {
          const topic = await call(options, "createForumTopic", { chat_id: chatId, name: asked });
          if (!isRecord(topic) || typeof topic["message_thread_id"] !== "number") throw new Error("no message_thread_id in the answer");
          state.topics[threadId] = { chatId, topicId: topic["message_thread_id"] };
          await save();
          return topic["message_thread_id"];
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          options.log(`telegram: createForumTopic (asked) for ${threadId} failed, sending in the main chat: ${reason}`);
          mainWhy.set(threadId, `createForumTopic failed: ${reason.slice(0, 200)}`);
          return undefined;
        }
      }
      const dot = event.id.lastIndexOf(".");
      const origin = dot < 0 ? undefined : inbound.get(event.id.slice(0, dot));
      if (origin === undefined || origin.chatId !== chatId) {
        mainWhy.set(threadId, origin === undefined ? "thread has no topic and this turn was not opened by a user message seen since the last restart (drive, event or older thread)" : "the user's message came from another chat");
        return undefined;
      }
      let topicId = origin.topicId;
      if (topicId === undefined && origin.open !== true) {
        mainWhy.set(threadId, "the user wrote in the main chat (a topic opens only for /new or a topic the user wrote in)");
        return undefined;
      }
      if (topicId === undefined) {
        const title = origin.title.replace(/\s+/g, " ").trim().slice(0, 60) || `rhobot ${threadId}`;
        try {
          const topic = await call(options, "createForumTopic", { chat_id: chatId, name: title });
          if (!isRecord(topic) || typeof topic["message_thread_id"] !== "number") throw new Error("no message_thread_id in the answer");
          topicId = topic["message_thread_id"];
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          options.log(`telegram: createForumTopic for ${threadId} failed, answering in the main chat: ${reason}`);
          mainWhy.set(threadId, `createForumTopic failed: ${reason.slice(0, 200)}`);
          return undefined;
        }
        // The user's words were written in the main chat: the topic opens with them, so it reads on its own.
        if (origin.title !== "") {
          await call(options, "sendMessage", { chat_id: chatId, message_thread_id: topicId, text: `💬 ${origin.title}`.slice(0, MAX_TEXT) }).catch(() => undefined);
        }
      }
      state.topics[threadId] = { chatId, topicId };
      await save();
      return topicId;
    })();
    creating.set(threadId, work);
    void work.finally(() => creating.delete(threadId)).catch(() => undefined);
    return work;
  };
  const enableTopics = async (): Promise<void> => {
    if (options.topics !== true) {
      // Topics are opt-in: with them enabled the Telegram app treats the DM as topic-capable even when no topic is used,
      // so turn the bot's topic mode off at Telegram too, not only in rhobot.
      await call(options, "setMySettings", { has_topics_enabled: false, has_topic_sidebar: false, allows_users_to_create_topics: false }).catch((error: unknown) => options.log(`telegram: setMySettings (topics off) failed: ${error instanceof Error ? error.message : String(error)}`));
      options.log("telegram: DM topics off");
      return;
    }
    let settingsOk = false;
    try {
      // allows_users_to_create_topics false: with it on, Telegram clients turn every main-chat message into a new topic
      // ("Type any message to create a new thread"). Off, the main chat stays a chat and topics open only by the bot (/new, send_message topic).
      await call(options, "setMySettings", { has_topics_enabled: true, has_topic_sidebar: true, allows_users_to_create_topics: false });
      settingsOk = true;
    } catch (error) {
      options.log(`telegram: setMySettings (topics) failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      const me = await call(options, "getMe", {});
      // has_topics_enabled may be missing from the answer (or nested): an accepted setMySettings counts as on, only an explicit false is off.
      const flag = isRecord(me) ? me["has_topics_enabled"] : undefined;
      topicsOn = flag === true || (settingsOk && flag !== false);
    } catch (error) {
      topicsOn = settingsOk;
      options.log(`telegram: getMe failed, topics ${settingsOk ? "on by setMySettings" : "stay off"}: ${error instanceof Error ? error.message : String(error)}`);
    }
    options.log(`telegram: DM topics ${topicsOn ? "on" : "off"}`);
  };

  const iface: Interface = {
    name: "TelegramDM",
    describe: "텔레그램 DM으로 사용자에게 보낼 메시지",
    // Without a conversation to answer, a message goes to the first allowed user.
    ...(options.allowedUserIds[0] === undefined ? {} : { defaultAddress: options.allowedUserIds[0] }),
    addressOf(event) {
      return isRecord(event.payload) ? event.payload["chatId"] : undefined;
    },
    async deliver(event, ctx) {
      const chatId = ctx.address;
      if (typeof chatId !== "number") throw new Error(`TelegramDM got message ${event.id} (${event.type}) with no chat id address`);
      // A reaction (the react tool) marks a user's message with an emoji; it sends no text.
      if (event.type === "reaction") {
        const payload = isRecord(event.payload) ? event.payload : {};
        // The react tool takes a number or a string id, so a Telegram id can arrive as a digit string ("2846").
        const raw = payload["messageId"];
        const messageId = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : raw;
        if (typeof messageId !== "number" || typeof payload["emoji"] !== "string") throw new Error(`TelegramDM got reaction ${event.id} without a numeric messageId and an emoji (messageId: ${JSON.stringify(raw)})`);
        await call(options, "setMessageReaction", { chat_id: chatId, message_id: messageId, reaction: [{ type: "emoji", emoji: payload["emoji"] }] });
        return;
      }
      // A pin (the pin_message tool): pins a message silently, or unpins it (no messageId: the most recently pinned one).
      if (event.type === "pin") {
        const payload = isRecord(event.payload) ? event.payload : {};
        const messageId = typeof payload["messageId"] === "number" ? payload["messageId"] : undefined;
        if (payload["unpin"] === true) {
          await call(options, "unpinChatMessage", { chat_id: chatId, ...(messageId === undefined ? {} : { message_id: messageId }) });
          return;
        }
        if (messageId === undefined) throw new Error(`TelegramDM got pin ${event.id} without a messageId`);
        await call(options, "pinChatMessage", { chat_id: chatId, message_id: messageId, disable_notification: true });
        return;
      }
      // The topic_manage tool: renames, closes or reopens the thread's own topic. A failure goes back to the agent.
      if (event.type === "topic") {
        const payload = isRecord(event.payload) ? event.payload : {};
        const state = await load();
        const own = event.threadId === undefined ? undefined : state.topics[event.threadId];
        if (own === undefined || own.chatId !== chatId) throw new Error("this thread has no Telegram topic (it talks in the main chat)");
        const target = { chat_id: chatId, message_thread_id: own.topicId };
        if (payload["action"] === "rename") {
          const name = typeof payload["name"] === "string" ? payload["name"].replace(/\s+/g, " ").trim().slice(0, 60) : "";
          if (name === "") throw new Error("rename needs a name");
          await call(options, "editForumTopic", { ...target, name });
        } else if (payload["action"] === "close") {
          await call(options, "closeForumTopic", target);
          own.closedAt ??= Date.now();
          await save();
        } else if (payload["action"] === "reopen") {
          await call(options, "reopenForumTopic", target);
          delete own.closedAt;
          await save();
        }
        else if (payload["action"] === "delete") {
          // Deletes the topic with every message in it; the thread falls back to the main chat.
          await call(options, "deleteForumTopic", target);
          if (event.threadId !== undefined) {
            delete state.topics[event.threadId];
            places.delete(event.threadId);
          }
          await save();
        } else throw new Error(`unknown topic action ${String(payload["action"])}`);
        return;
      }
      // The thread's DM topic, if it has one: every message of the thread goes there.
      const topicId = await topicFor(event, chatId);
      if (event.threadId !== undefined && topicsOn) places.set(event.threadId, topicId ?? 0);
      const inTopic = topicId === undefined ? {} : { message_thread_id: topicId };
      const where = !topicsOn && topicId === undefined && options.topics !== true ? undefined : topicId !== undefined ? `Telegram topic ${topicId}` : `Telegram main chat: ${(event.threadId === undefined ? undefined : mainWhy.get(event.threadId)) ?? "not sent by a thread"}`;
      const stamp = (receipt: { messageIds: number[] } | undefined) => (where === undefined ? receipt : { ...(receipt ?? {}), where });
      // payload.replyTo (a message id) makes the message a reply to it; a vanished message still lets it go out unattached.
      // A message from another topic is not attached (a reply across topics would pull the answer out of its topic).
      const rawReplyTo = isRecord(event.payload) && typeof event.payload["replyTo"] === "number" ? event.payload["replyTo"] : undefined;
      const replyTopic = rawReplyTo === undefined ? undefined : messageTopics.get(rawReplyTo);
      const replyTo = rawReplyTo !== undefined && (replyTopic === undefined || replyTopic === (topicId ?? 0)) ? rawReplyTo : undefined;
      const replyParameters = replyTo === undefined ? undefined : { message_id: replyTo, allow_sending_without_reply: true };
      const reply = { ...inTopic, ...(replyParameters === undefined ? {} : { reply_parameters: replyParameters }) };
      // A sticker (the send_sticker tool) goes out by its file id.
      if (event.type === "sticker") {
        const payload = isRecord(event.payload) ? event.payload : {};
        if (typeof payload["fileId"] !== "string") throw new Error(`TelegramDM got sticker ${event.id} without a fileId`);
        try {
          return stamp(receiptOf(await call(options, "sendSticker",{ chat_id: chatId, sticker: payload["fileId"], ...reply })));
        } finally {
          redrawDraft(chatId);
        }
      }
      // A widget (the send_widget tool): sandboxed HTML inside the message (Bot API 10.4).
      if (event.type === "widget") {
        const payload = isRecord(event.payload) ? event.payload : {};
        if (typeof payload["html"] !== "string") throw new Error(`TelegramDM got widget ${event.id} without html`);
        try {
          const caption = typeof payload["caption"] === "string" ? payload["caption"].slice(0, 1024) : "";
          // A refusal throws: it comes back to the agent as the send_widget tool's error (ctx.emitDelivered), not to the chat.
          return stamp(receiptOf(await call(options, "sendWidget", { chat_id: chatId, html: payload["html"], caption, allow_queries: true, ...reply })));
        } finally {
          redrawDraft(chatId);
        }
      }
      // A file (the send_file tool): a local path or inline text content, as a document or (asPhoto) a photo.
      if (event.type === "file") {
        const payload = isRecord(event.payload) ? event.payload : {};
        const path = typeof payload["path"] === "string" ? payload["path"] : undefined;
        const content = typeof payload["content"] === "string" ? payload["content"] : undefined;
        const fileName = typeof payload["fileName"] === "string" ? payload["fileName"] : path?.split("/").pop();
        if ((path === undefined) === (content === undefined) || fileName === undefined) throw new Error(`TelegramDM got file ${event.id} without exactly one of path and content, or without a file name`);
        const data = path !== undefined ? new Uint8Array(await readFile(path)) : new TextEncoder().encode(content);
        const asPhoto = payload["asPhoto"] === true;
        const fields: Record<string, string> = {
          chat_id: String(chatId),
          ...(topicId === undefined ? {} : { message_thread_id: String(topicId) }),
          ...(typeof payload["caption"] === "string" && payload["caption"] !== "" ? { caption: payload["caption"].slice(0, 1024) } : {}),
          ...(replyParameters === undefined ? {} : { reply_parameters: JSON.stringify(replyParameters) }),
        };
        // The chat shows "sending a photo/file…" while the upload runs (typing would say the bot is writing text).
        void call(options, "sendChatAction", { chat_id: chatId, action: asPhoto ? "upload_photo" : "upload_document", ...inTopic }).catch(() => {});
        try {
          return stamp(receiptOf(await upload(options, asPhoto ? "sendPhoto" : "sendDocument", fields, asPhoto ? "photo" : "document", data, fileName)));
        } finally {
          redrawDraft(chatId);
        }
      }
      // A progress event journaled by an older version (progress now goes through the draft resource): nothing to keep in the chat.
      if (isRecord(event.payload) && isRecord(event.payload["progress"])) return;
      const request = isRecord(event.payload) && isRecord(event.payload["request"]) ? event.payload["request"] : undefined;
      const requestId = request !== undefined && typeof request["id"] === "string" ? request["id"] : undefined;
      const choices = request !== undefined && Array.isArray(request["options"]) ? request["options"].map(String) : [];
      // request.held: a decision someone else answers first (the AI deploy review); its buttons come later with release().
      const held = request?.["held"] === true;
      // A link button (send_message's button): payload.body is the text without the link, which rides on the button instead;
      // webApp opens it as a Mini App (Telegram allows web_app buttons in private chats, which a DM is).
      const button = isRecord(event.payload) && isRecord(event.payload["button"]) && typeof event.payload["button"]["text"] === "string" && typeof event.payload["button"]["url"] === "string" ? event.payload["button"] : undefined;
      // payload.initiative (an initiative_log id) puts the feedback row under an unsolicited message, after any link button.
      const initiative = isRecord(event.payload) && typeof event.payload["initiative"] === "string" && /^[^:]+$/.test(event.payload["initiative"]) ? event.payload["initiative"] : undefined;
      const rows = [
        ...(button === undefined ? [] : [[button["webApp"] === true ? { text: button["text"], web_app: { url: button["url"] } } : { text: button["text"], url: button["url"] }]]),
        ...(initiative === undefined ? [] : [FEEDBACK_BUTTONS.map((b) => ({ text: b.label, callback_data: `f:${initiative}:${b.outcome}` }))]),
      ];
      const buttonMarkup = rows.length === 0 ? undefined : { inline_keyboard: rows };
      const body = button !== undefined && isRecord(event.payload) && typeof event.payload["body"] === "string" ? event.payload["body"] : textOf(event.payload);
      // payload.pin (send_message's pin): the first chunk is pinned once sent.
      const pin = isRecord(event.payload) && event.payload["pin"] === true;
      const messageIds: number[] = [];
      try {
        const parts = chunks(body);
        for (const [i, part] of parts.entries()) {
          // The answer affordance rides on the last chunk: an inline keyboard for a decision, or the link button. An input question
          // carries no force_reply: clients keep an unanswered force_reply as the chat's reply bar and re-attach it on every visit,
          // so a question the user answered without Telegram's reply (or never) kept popping up. A reply to it still answers it.
          // The first plain message after this change carries remove_keyboard once, to clear a force_reply bar left by older versions.
          const isInput = requestId !== undefined && request?.["kind"] !== "decision";
          const clearStale = i === parts.length - 1 && buttonMarkup === undefined && requestId === undefined && await (async () => { const s = await load(); return s.forceReplyCleared !== true && Object.keys(s.inputs).length > 0; })();
          const markup =
            i < parts.length - 1 ? undefined
            : requestId === undefined ? buttonMarkup ?? (clearStale ? { remove_keyboard: true } : undefined)
            : request?.["kind"] === "decision" ? held ? undefined : { inline_keyboard: choices.map((text, index) => [{ text, callback_data: `d:${requestId}:${index}` }]) }
            : undefined;
          // The reply rides on the first chunk.
          const base = { chat_id: chatId, text: part, ...(i === 0 ? reply : inTopic), ...(markup === undefined ? {} : { reply_markup: markup }) };
          // HTML rich text; invalid markup (a stray < or &, a tag split across chunks) makes Telegram answer 400, so retry as plain text.
          const sent = await call(options, "sendMessage", { ...base, parse_mode: "HTML" }).catch((error: unknown) => {
            if (isRecord(error) && error["status"] === 400) return call(options, "sendMessage", base);
            throw error;
          });
          if (isRecord(sent) && typeof sent["message_id"] === "number") messageIds.push(sent["message_id"]);
          if (pin && i === 0 && isRecord(sent) && typeof sent["message_id"] === "number") {
            // The message is already out: a failed pin is logged, not thrown, so a retry does not send it twice.
            await call(options, "pinChatMessage", { chat_id: chatId, message_id: sent["message_id"], disable_notification: true }).catch((error: unknown) => {
              options.log(`telegram: pinChatMessage ${sent["message_id"]} failed: ${error instanceof Error ? error.message : JSON.stringify(error)}`);
            });
          }
          if (clearStale && isRecord(sent)) {
            const state = await load();
            state.forceReplyCleared = true;
            await save();
          }
          if ((markup !== undefined || (held && i === parts.length - 1) || (isInput && i === parts.length - 1)) && requestId !== undefined) {
            const state = await load();
            if (request?.["kind"] === "decision") {
              state.decisions[requestId] = choices;
              if (isRecord(sent) && typeof sent["message_id"] === "number") state.sent[requestId] = { chatId, messageId: sent["message_id"], text: part };
            } else if (isRecord(sent) && typeof sent["message_id"] === "number") state.inputs[String(sent["message_id"])] = requestId;
            await save();
          }
        }
        // The message is already out: failing to remember its author is logged, not thrown, so a retry does not send it twice.
        if (event.threadId !== undefined && messageIds.length > 0) {
          const threadId = event.threadId;
          try {
            const state = await load();
            for (const id of messageIds) state.authors[String(id)] = threadId;
            lastBot.set(`${chatId}:${topicId ?? 0}`, { threadId, text: body.length > 300 ? `${body.slice(0, 300)}…` : body });
            const ids = Object.keys(state.authors);
            for (const id of ids.slice(0, Math.max(0, ids.length - AUTHORS_KEEP))) delete state.authors[id];
            await save();
          } catch (error) {
            options.log(`telegram: remembering the author of ${messageIds.join(",")} failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        return stamp(messageIds.length === 0 ? undefined : { messageIds });
      } finally {
        // The sender's typing and draft are returned by the orchestrator; the other threads' drafts come back here.
        redrawDraft(chatId);
      }
    },
    resources: {
      // mux, not shared: every holder change is drawn, since threads in different topics type in different places.
      typing: { policy: "mux", render: (address, holdings) => { if (typeof address === "number") renderTyping(address, holdings); } },
      // A draft nobody updated for 10 minutes is returned on its own.
      draft: { policy: "mux", leaseMs: 10 * 60_000, render: (address, holdings) => { if (typeof address === "number") renderDraft(address, holdings); } },
    },
  };

  return {
    iface,
    stickers: telegramStickers(options),
    pollOnce,
    /**
     * A Mini App's initData (Telegram.WebApp.initData), checked as Telegram documents it: HMAC-SHA256 of the sorted
     * key=value lines under the key HMAC-SHA256("WebAppData", bot token), signed within maxAgeS, by an allowed user.
     * Returns that user's id, or undefined when any check fails.
     */
    verifyInitData(initData: string, maxAgeS = 86_400): number | undefined {
      const params = new URLSearchParams(initData);
      const hash = params.get("hash");
      if (hash === null || !/^[0-9a-f]{64}$/.test(hash)) return undefined;
      params.delete("hash");
      const check = [...params.entries()].map(([k, v]) => `${k}=${v}`).sort().join("\n");
      const secret = createHmac("sha256", "WebAppData").update(options.token).digest();
      const expected = createHmac("sha256", secret).update(check).digest();
      if (!timingSafeEqual(expected, Buffer.from(hash, "hex"))) return undefined;
      const authDate = Number(params.get("auth_date"));
      if (!Number.isFinite(authDate) || Date.now() / 1000 - authDate > maxAgeS) return undefined;
      let user: unknown;
      try {
        user = JSON.parse(params.get("user") ?? "null");
      } catch {
        return undefined;
      }
      const id = isRecord(user) && typeof user["id"] === "number" ? user["id"] : undefined;
      return id !== undefined && allowed.has(id) ? id : undefined;
    },
    /** The chat menu button opens url as a Mini App (the relay's /app board) instead of the command list; commands stay under "/". */
    async setMenuApp(url: string): Promise<void> {
      menuAppUrl = url;
      try {
        await call(options, "setChatMenuButton", { menu_button: { type: "web_app", text: "rhobot", web_app: { url } } });
        options.log(`telegram: menu button opens ${url}`);
      } catch (error) {
        options.log(`telegram: setting the Mini App menu button failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    /** A decision closed elsewhere (superseded, its thread archived): its buttons come off and the message says why. Never throws. */
    async retire(requestId, note) {
      try {
        const state = await load();
        const at = state.sent[requestId];
        delete state.decisions[requestId];
        delete state.sent[requestId];
        await save();
        if (at === undefined) return;
        await call(options, "editMessageText", { chat_id: at.chatId, message_id: at.messageId, text: `${at.text}\n\n⏭ ${note}`.slice(0, MAX_TEXT) });
      } catch (error) {
        options.log(`telegram: retiring ${requestId} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    /** A held decision's progress (where the AI review is): its stage section is rewritten in place, still without buttons. Never throws. */
    async stage(requestId, stage) {
      try {
        const state = await load();
        const at = state.sent[requestId];
        if (at === undefined || state.decisions[requestId] === undefined) return;
        const text = withStage(at.text, stage).slice(0, MAX_TEXT);
        if (text === at.text) return;
        at.text = text;
        await save();
        await call(options, "editMessageText", { chat_id: at.chatId, message_id: at.messageId, text });
      } catch (error) {
        options.log(`telegram: staging ${requestId} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    /** A held decision (request.held) now needs the user: the note joins the message and its buttons appear. Never throws. */
    async release(requestId, note) {
      try {
        const state = await load();
        const at = state.sent[requestId];
        const choices = state.decisions[requestId];
        if (at === undefined || choices === undefined) return;
        at.text = `${at.text}\n\n${note}`.slice(0, MAX_TEXT);
        await save();
        await call(options, "editMessageText", { chat_id: at.chatId, message_id: at.messageId, text: at.text, reply_markup: { inline_keyboard: choices.map((text, index) => [{ text, callback_data: `d:${requestId}:${index}` }]) } });
      } catch (error) {
        options.log(`telegram: releasing ${requestId} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    start(submit) {
      // The chat menu button lists the bot's commands; a failure only costs the menu, never the polling.
      if (loop === undefined) {
        void enableTopics();
        void (async () => {
          try {
            await call(options, "setMyCommands", { commands: TELEGRAM_COMMANDS });
            if (menuAppUrl === undefined) await call(options, "setChatMenuButton", { menu_button: { type: "commands" } });
          } catch (error) {
            options.log(`telegram: setting the command menu failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        })();
      }
      loop ??= (async () => {
        while (!abort.signal.aborted) {
          try {
            await pollOnce(submit, abort.signal);
          } catch (error) {
            if (abort.signal.aborted) return;
            options.log(`telegram: ${error instanceof Error ? error.message : String(error)}`);
            await new Promise((resolve) => setTimeout(resolve, 5000));
          }
        }
      })();
    },
    stop() {
      abort.abort();
      for (const key of [...typing.keys()]) stopTyping(key);
      for (const key of [...drafts.keys()]) stopDraft(key);
    },
  };
}
