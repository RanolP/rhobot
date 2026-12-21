import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { cliBin } from "../config/paths.ts";
import { AMP_PAGE, AMP_RESULT_MAX, type AmpCall, type AmpItem, renderChatItems } from "./amp.ts";

/**
 * The user's Claude Code cloud sessions (claude.ai/code) inside the panel, like the Amp threads: the list as sidebar rows,
 * one session's conversation as chat bubbles, and a message sent into it with `claude -p <text> --cloud <id>`.
 * Reads go to the sessions API the claude CLI itself uses (not publicly documented: GET /v1/code/sessions and
 * /v1/code/sessions/{id}/events on api.anthropic.com), with the claude CLI's own claude.ai OAuth token, read from the
 * keychain entry that CLI writes (a credential outside rhobot's own secret store, used read-only and only for these two
 * reads). The token stays in this process's request headers: it is never logged, stored or handed on, and no error
 * message quotes it. Reads are cached and
 * refreshed in the background, as for Amp.
 */
export type CloudSession = { id: string; title: string; status?: string; model?: string; updated?: string; url?: string };
type State = { at: number; sessions?: CloudSession[]; error?: string };
type Doc = { at: number; items?: AmpItem[]; error?: string };

const API = "https://api.anthropic.com";
const FRESH_MS = 60_000;
/** A session id as the API lists it (cse_…); the CLI's session_… spelling is the same suffix. Nothing else reaches a request path. */
export const CC_ID = /^cse_[A-Za-z0-9]{1,80}$/;
export const ccId = (id: string) => (id.startsWith("session_") ? `cse_${id.slice("session_".length)}` : id);

let state: State = { at: 0 };
let running: Promise<void> | undefined;
const docs = new Map<string, Doc>();
const docRuns = new Map<string, Promise<void>>();
const hot = new Map<string, number>();

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v : undefined);

type Cred = { token: string; org?: string; expiresAt?: number };

const run = (cmd: string, args: string[], timeout = 20_000): Promise<string> =>
  new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { timeout, maxBuffer: 1 << 20 }, (err, stdout, stderr) => (err ? reject(new Error((stderr || err.message).trim().split("\n").slice(-2).join(" "))) : resolve(stdout)));
    child.stdin?.end();
  });

/** The claude CLI's claude.ai login: the keychain entry it writes, and the organization from ~/.claude.json. */
async function readCred(): Promise<Cred> {
  let raw: string;
  try {
    raw = await run("security", ["find-generic-password", "-s", "Claude Code-credentials", "-w"]);
  } catch {
    throw new Error("Claude 로그인을 키체인에서 못 찾았어. 터미널에서 claude auth login을 한 번 해 줘.");
  }
  let o: { claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown } };
  try {
    o = JSON.parse(raw) as typeof o;
  } catch {
    // The parse error quotes its input, which is the credential: say only that it did not parse.
    throw new Error("키체인의 Claude 로그인을 읽지 못했어(형식이 달라). claude auth login을 한 번 해 줘.");
  }
  const token = str(o.claudeAiOauth?.accessToken);
  if (!token) throw new Error("키체인의 Claude 로그인에 토큰이 없어. claude auth login을 한 번 해 줘.");
  let org: string | undefined;
  try {
    org = str((JSON.parse(await readFile(join(homedir(), ".claude.json"), "utf8")) as { oauthAccount?: { organizationUuid?: unknown } }).oauthAccount?.organizationUuid);
  } catch {
    /* the organization header is best effort */
  }
  const exp = o.claudeAiOauth?.expiresAt;
  return { token, ...(org ? { org } : {}), ...(typeof exp === "number" ? { expiresAt: exp } : {}) };
}

/** The panel never renews the login itself: an expired one is reported, and the claude CLI renews it the next time it runs. */
async function cred(): Promise<Cred> {
  const c = await readCred();
  if (c.expiresAt !== undefined && c.expiresAt <= Date.now()) throw new Error("Claude 로그인이 만료됐어. 터미널에서 claude를 한 번 열면 갱신돼.");
  return c;
}

async function api(path: string): Promise<unknown> {
  const c = await cred();
  const res = await fetch(`${API}${path}`, {
    headers: { authorization: `Bearer ${c.token}`, "anthropic-version": "2023-06-01", "content-type": "application/json", ...(c.org ? { "x-organization-uuid": c.org } : {}) },
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 401 || res.status === 403) throw new Error(`Claude 세션 API가 로그인을 거절했어(HTTP ${res.status}). 터미널에서 claude를 한 번 열면 로그인이 갱신돼.`);
  if (!res.ok) throw new Error(`Claude 세션 API ${path.split("?")[0]} HTTP ${res.status}`);
  return res.json();
}

/** The listing, leniently (the schema is not documented): archived sessions stay out, newest activity first. */
export function parseSessions(raw: unknown): CloudSession[] {
  const rows = Array.isArray((raw as { data?: unknown })?.data) ? (raw as { data: unknown[] }).data : Array.isArray(raw) ? raw : [];
  const out: CloudSession[] = [];
  for (const r of rows) {
    if (typeof r !== "object" || r === null) continue;
    const o = r as Record<string, unknown>;
    const id = str(o["id"]);
    if (!id || !CC_ID.test(ccId(id))) continue;
    if (o["status"] === "archived" || o["archived"] === true) continue;
    const config = typeof o["config"] === "object" && o["config"] !== null ? (o["config"] as Record<string, unknown>) : {};
    const updated = str(o["last_event_at"]) ?? str(o["updated_at"]) ?? str(o["created_at"]);
    const model = str(config["model"]) ?? str(o["model"]);
    const url = str(o["session_url"]);
    const status = str(o["worker_status"]) ?? str(o["status"]);
    out.push({ id: ccId(id), title: str(o["title"]) ?? "(제목 없음)", ...(status ? { status } : {}), ...(model ? { model } : {}), ...(updated ? { updated } : {}), ...(url ? { url } : {}) });
  }
  return out.sort((a, b) => (b.updated ?? "").localeCompare(a.updated ?? ""));
}

function refresh(): Promise<void> {
  running ??= api("/v1/code/sessions?limit=40")
    .then((raw) => void (state = { at: Date.now(), sessions: parseSessions(raw) }))
    .catch((e: unknown) => void (state = { at: Date.now(), ...(state.sessions ? { sessions: state.sessions } : {}), error: e instanceof Error ? e.message : String(e) }))
    .finally(() => (running = undefined));
  return running;
}

/** The latest list: waits only for the first read; later reads get the cache and refresh it when stale. */
export async function ccSessions(): Promise<State> {
  if (state.at === 0) await refresh();
  else if (Date.now() - state.at > FRESH_MS) void refresh();
  return state;
}

type Block = Record<string, unknown>;
const blocks = (content: unknown): Block[] => (typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? (content.filter((b) => typeof b === "object" && b !== null) as Block[]) : []);
const resultText = (content: unknown): string =>
  typeof content === "string" ? content : blocks(content).map((b) => (typeof b["text"] === "string" ? b["text"] : b["type"] === "image" ? "[이미지]" : "")).filter((s) => s !== "").join("\n");

/**
 * A session's events (oldest first) as chat items: each event's payload is a Claude Code stream-json message, so the
 * user's text and Claude's text are bubbles, and Claude's tool_use blocks joined with the tool_result blocks that answer
 * them (by id) are one run of steps, as a rhobot thread draws its own.
 */
export function ccItems(events: unknown[]): AmpItem[] {
  const items: AmpItem[] = [];
  const calls = new Map<string, AmpCall>();
  const runOf = (): AmpCall[] => {
    const last = items[items.length - 1];
    if (last?.kind === "calls") return last.calls;
    const list: AmpCall[] = [];
    items.push({ kind: "calls", calls: list });
    return list;
  };
  for (const e of events) {
    const p = (typeof e === "object" && e !== null ? (e as { payload?: unknown }).payload : undefined) as { type?: unknown; message?: { content?: unknown }; parent_tool_use_id?: unknown; isMeta?: unknown } | undefined;
    if (!p || (p.type !== "user" && p.type !== "assistant")) continue;
    // A subagent's own turns stay inside its Task call, as in the CLI.
    if (typeof p.parent_tool_use_id === "string" || p.isMeta === true) continue;
    for (const b of blocks(p.message?.content)) {
      if (b["type"] === "text" && typeof b["text"] === "string" && b["text"].trim() !== "") {
        // The CLI's wrapped notices (<command-name>, <system-reminder>, …) are not something anyone said.
        if (p.type === "user" && /^\s*<[a-z-]+>/.test(b["text"])) continue;
        items.push({ kind: p.type, text: b["text"].trim() });
      } else if (b["type"] === "tool_use") {
        const call: AmpCall = { name: typeof b["name"] === "string" ? b["name"] : "tool", input: b["input"] ?? {} };
        runOf().push(call);
        if (typeof b["id"] === "string") calls.set(b["id"], call);
      } else if (b["type"] === "tool_result") {
        const full = resultText(b["content"]);
        const text = full.length > AMP_RESULT_MAX ? `${full.slice(0, AMP_RESULT_MAX)}\n… (${full.length - AMP_RESULT_MAX}자 생략)` : full;
        const result = { text, ...(b["is_error"] === true ? { error: true as const } : {}) };
        const call = typeof b["tool_use_id"] === "string" ? calls.get(b["tool_use_id"]) : undefined;
        if (call) call.result = result;
        else runOf().push({ name: "tool_result", input: {}, result });
      }
    }
  }
  return items;
}

const seq = (e: unknown) => Number((e as { sequence_num?: unknown })?.sequence_num ?? NaN);

/** The newest events of a session, a few pages back (the API pages newest first, backward by cursor). */
async function readEvents(id: string): Promise<unknown[]> {
  const all: unknown[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 5; page++) {
    const raw = (await api(`/v1/code/sessions/${id}/events?limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`)) as { data?: unknown[]; resume_cursor?: unknown; next_cursor?: unknown };
    const data = Array.isArray(raw?.data) ? raw.data : [];
    all.push(...data);
    const next = str(raw?.resume_cursor) ?? str(raw?.next_cursor);
    if (data.length === 0 || next === undefined || next === cursor) break;
    cursor = next;
  }
  const seen = new Set<string>();
  return all
    .filter((e) => {
      const k = String((e as { event_id?: unknown })?.event_id ?? Math.random());
      return seen.has(k) ? false : (seen.add(k), true);
    })
    .sort((a, b) => (seq(a) || 0) - (seq(b) || 0));
}

function refreshDoc(id: string): Promise<void> {
  const ongoing = docRuns.get(id);
  if (ongoing) return ongoing;
  const r = readEvents(id)
    .then((events) => void docs.set(id, { at: Date.now(), items: ccItems(events) }))
    .catch((e: unknown) => {
      const prev = docs.get(id)?.items;
      docs.set(id, { at: Date.now(), ...(prev ? { items: prev } : {}), error: e instanceof Error ? e.message : String(e) });
    })
    .finally(() => docRuns.delete(id));
  docRuns.set(id, r);
  return r;
}

/** One session's conversation, cached like the list; read every few seconds for a while after a message was sent. */
export async function ccSession(id: string): Promise<Doc> {
  const d = docs.get(id);
  const fresh = (hot.get(id) ?? 0) > Date.now() ? 4_000 : FRESH_MS;
  if (!d) await refreshDoc(id);
  else if (Date.now() - d.at > fresh) void refreshDoc(id);
  return docs.get(id) ?? { at: 0 };
}

function ago(at: string | undefined): string {
  const t = at === undefined ? NaN : Date.parse(at);
  if (Number.isNaN(t)) return "";
  const m = Math.max(0, Math.floor((Date.now() - t) / 60_000));
  return m < 1 ? "방금" : m < 60 ? `${m}분 전` : m < 1440 ? `${Math.floor(m / 60)}시간 전` : `${Math.floor(m / 1440)}일 전`;
}

const webUrl = (s: CloudSession | undefined, id: string) => s?.url?.startsWith("http") ? s.url : `https://claude.ai/code/session_${id.slice("cse_".length)}`;

/** The list page: newest first, each a link that opens the conversation here. */
export function renderCc(s: State): string {
  const err = s.error ? `<p class="meta">⚠️ ${esc(s.error)}</p>` : "";
  const list = s.sessions ?? [];
  if (list.length === 0) return err || `<p class="meta">Claude 클라우드 세션이 없어.</p>`;
  const rows = list.map((t) => `<li><a href="/cc/${encodeURIComponent(t.id)}"><span class="tt">${esc(t.title)}</span></a> <span class="meta">${esc([t.status, ago(t.updated)].filter(Boolean).join(" · "))}</span></li>`).join("");
  return `${err}<ul class="tree amp-threads">${rows}</ul>`;
}

export function renderCcSession(d: Doc, drawCalls?: (key: string, calls: AmpCall[]) => string, show = AMP_PAGE): string {
  return renderChatItems(d.items ?? [], d.error, "cc", drawCalls, show);
}

const listed = (id: string) => state.sessions?.find((t) => t.id === id);
export const ccTitle = (id: string) => listed(id)?.title ?? id;
export const ccModel = (id: string) => listed(id)?.model;

/** The view's header: what it runs on and when it last moved, back to the list and claude.ai. */
export function ccHeader(id: string): string {
  const s = listed(id);
  const parts = [s?.model ? `<b>${esc(s.model)}</b>` : "", s?.status ? esc(s.status) : "", ago(s?.updated)].filter((x) => x !== "");
  const sub = parts.length > 0 ? `<span class="agent">Claude · ${parts.join(" · ")}</span> ` : "";
  return `${sub}<span class="meta"><a href="/cc">← Claude</a> · <a href="${esc(webUrl(s, id))}" target="_blank" rel="noopener">claude.ai ↗</a></span>`;
}

/** Queues one message into the session (`claude -p <text> --cloud <id> --output-format json`); the reply shows as the view re-reads. */
export async function ccSend(id: string, text: string): Promise<{ ok: boolean; error?: string }> {
  if (!CC_ID.test(id)) return { ok: false, error: "Claude 세션 id가 아니야." };
  const bin = cliBin("claude");
  if (!bin) return { ok: false, error: "이 맥에서 claude CLI를 찾지 못했어." };
  try {
    const out = await run(bin, ["-p", text, "--cloud", id, "--output-format", "json"], 60_000);
    const last = out.trim().split("\n").pop() ?? "";
    let r: { ok?: unknown; error?: unknown } = {};
    try {
      r = JSON.parse(last) as typeof r;
    } catch {
      /* plain text output: the exit code said it went */
    }
    hot.set(id, Date.now() + 15 * 60_000);
    docs.delete(id);
    return r.ok === false ? { ok: false, error: typeof r.error === "string" ? r.error : "보내기 실패" } : { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
