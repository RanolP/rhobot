import { execFile } from "node:child_process";
import { cliBin } from "../config/paths.ts";
import { markdown } from "./whats-new.ts";

/**
 * The user's Amp threads (ampcode.com) inside the panel, read through the signed-in `amp` CLI so rhobot never holds Amp's
 * credentials: the list (`amp threads list --json`) as sidebar rows and a page, and one thread's conversation
 * (`amp threads markdown`) drawn as chat bubbles like a rhobot thread. Each read is cached and refreshed in the
 * background: the page view re-reads every few seconds, and a read must not start a CLI run each time.
 */
export type AmpThread = { id: string; title: string; updated?: string };
type State = { at: number; threads?: AmpThread[]; error?: string };
type Doc = { at: number; md?: string; error?: string };

const FRESH_MS = 60_000;
let state: State = { at: 0 };
let running: Promise<void> | undefined;
const docs = new Map<string, Doc>();
const docRuns = new Map<string, Promise<void>>();

/** An Amp thread id as the CLI and ampcode.com write it (T-<uuid>); anything else never reaches the CLI. */
export const AMP_ID = /^T-[A-Za-z0-9-]{1,80}$/;

const ampBin = () => cliBin("amp");
const tail = (s: string) => s.trim().split("\n").slice(-3).join(" ");

/** One CLI listing, parsed leniently (the JSON schema is not documented; id and a title-like field are what is used). */
export function parseAmpList(stdout: string): AmpThread[] {
  const raw: unknown = JSON.parse(stdout);
  const rows = Array.isArray(raw) ? raw : Array.isArray((raw as { threads?: unknown })?.threads) ? (raw as { threads: unknown[] }).threads : [];
  const out: AmpThread[] = [];
  for (const r of rows) {
    if (typeof r !== "object" || r === null) continue;
    const o = r as Record<string, unknown>;
    if (typeof o["id"] !== "string") continue;
    const title = [o["title"], o["name"], o["summary"]].find((v): v is string => typeof v === "string" && v.trim() !== "");
    const updated = [o["updated"], o["updatedAt"], o["lastActivity"], o["created"]].find((v): v is string => typeof v === "string");
    out.push({ id: o["id"], title: title ?? "(제목 없음)", ...(updated === undefined ? {} : { updated }) });
  }
  return out.sort((a, b) => (b.updated ?? "").localeCompare(a.updated ?? ""));
}

function refresh(): Promise<void> {
  running ??= new Promise<void>((resolve) => {
    const bin = ampBin();
    if (!bin) {
      state = { at: Date.now(), error: "이 맥에서 amp CLI를 찾지 못했어." };
      return resolve();
    }
    execFile(bin, ["threads", "list", "--json", "--limit", "40", "--no-color"], { timeout: 20_000, maxBuffer: 8 << 20 }, (err, stdout, stderr) => {
      const keep = state.threads ? { threads: state.threads } : {};
      if (err) state = { at: Date.now(), ...keep, error: tail(stderr || err.message) };
      else {
        try {
          state = { at: Date.now(), threads: parseAmpList(stdout) };
        } catch (e) {
          state = { at: Date.now(), ...keep, error: `amp threads list 출력이 JSON이 아니야: ${(e as Error).message}` };
        }
      }
      resolve();
    });
  }).finally(() => (running = undefined));
  return running;
}

/** The latest list: waits only for the very first run; later reads get the cached list and start a refresh when it is stale. */
export async function ampThreads(): Promise<State> {
  if (state.at === 0) await refresh();
  else if (Date.now() - state.at > FRESH_MS) void refresh();
  return state;
}

function refreshDoc(id: string): Promise<void> {
  const ongoing = docRuns.get(id);
  if (ongoing) return ongoing;
  const run = new Promise<void>((resolve) => {
    const bin = ampBin();
    const prev = docs.get(id);
    const keep = prev?.md === undefined ? {} : { md: prev.md };
    if (!bin) {
      docs.set(id, { at: Date.now(), error: "이 맥에서 amp CLI를 찾지 못했어." });
      return resolve();
    }
    execFile(bin, ["threads", "markdown", id], { timeout: 30_000, maxBuffer: 32 << 20 }, (err, stdout, stderr) => {
      docs.set(id, err ? { at: Date.now(), ...keep, error: tail(stderr || err.message) } : { at: Date.now(), md: stdout });
      resolve();
    });
  }).finally(() => docRuns.delete(id));
  docRuns.set(id, run);
  return run;
}

/** One thread's markdown, cached like the list. */
export async function ampThread(id: string): Promise<Doc> {
  const d = docs.get(id);
  if (!d) await refreshDoc(id);
  else if (Date.now() - d.at > FRESH_MS) void refreshDoc(id);
  return docs.get(id) ?? { at: 0 };
}

export type AmpTurn = { role: "user" | "assistant" | "tool"; text: string };

/**
 * Splits `amp threads markdown` into turns at its role headings ("## User", "## Assistant", also "Human"/"Amp"),
 * keeping everything under a heading as that turn's markdown. A document without such headings is one assistant turn,
 * so an unexpected format still reads in full rather than vanishing.
 */
export function parseAmpTurns(md: string): AmpTurn[] {
  const turns: AmpTurn[] = [];
  let cur: AmpTurn | undefined;
  const pre: string[] = [];
  let fence = false;
  for (const line of md.replace(/\r\n/g, "\n").split("\n")) {
    if (/^```/.test(line)) fence = !fence;
    const h = fence ? null : /^#{1,3}\s*(user|human|사용자|assistant|amp|ai)\s*:?\s*$/i.exec(line);
    if (h) {
      if (cur) turns.push(cur);
      cur = { role: /^(user|human|사용자)$/i.test(h[1] as string) ? "user" : "assistant", text: "" };
      continue;
    }
    if (cur) cur.text += `${line}\n`;
    else pre.push(line);
  }
  if (cur) turns.push(cur);
  if (turns.length === 0) return md.trim() === "" ? [] : [{ role: "assistant", text: md }];
  // Amp writes tool results under "## User" too; they are the tool's output, not something the user said.
  return turns
    .map((t) => ({ ...t, text: t.text.trim() }))
    .filter((t) => t.text !== "")
    .map((t) => (t.role === "user" && /^\*\*Tool Result:?\*\*/.test(t.text) ? { ...t, role: "tool" as const } : t));
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

function ago(at: string | undefined): string {
  const t = at === undefined ? NaN : Date.parse(at);
  if (Number.isNaN(t)) return "";
  const m = Math.max(0, Math.floor((Date.now() - t) / 60_000));
  return m < 1 ? "방금" : m < 60 ? `${m}분 전` : m < 1440 ? `${Math.floor(m / 60)}시간 전` : `${Math.floor(m / 1440)}일 전`;
}

/** The Amp page: newest first, each thread a link that opens its conversation here in the panel. */
export function renderAmp(s: State): string {
  const err = s.error ? `<p class="meta">⚠️ ${esc(s.error)}</p>` : "";
  const list = s.threads ?? [];
  if (list.length === 0) return err || `<p class="meta">Amp 스레드가 없어.</p>`;
  const rows = list.map((t) => `<li><a href="/amp/${encodeURIComponent(t.id)}"><span class="tt">${esc(t.title)}</span></a> <span class="meta">${esc(ago(t.updated))}</span></li>`).join("");
  return `${err}<ul class="tree amp-threads">${rows}</ul>`;
}

/** One Amp thread drawn as a conversation: the user's turns as sent bubbles, Amp's as replies, like a rhobot thread. */
export function renderAmpThread(id: string, d: Doc): string {
  const err = d.error ? `<p class="meta">⚠️ ${esc(d.error)}</p>` : "";
  const turns = d.md === undefined ? [] : parseAmpTurns(d.md);
  const body = turns
    .map((t) => (t.role === "tool" ? `<details class="msg sys"><summary class="meta">도구 결과</summary><div class="text">${markdown(t.text)}</div></details>` : `<div class="msg ${t.role === "user" ? "in" : "out"}"><div class="text">${markdown(t.text)}</div></div>`))
    .join("");
  const foot = `<p class="meta"><a href="/amp">← Amp 스레드</a> · <a href="https://ampcode.com/threads/${encodeURIComponent(id)}" target="_blank" rel="noopener">ampcode.com ↗</a></p>`;
  return `${err}<div class="amp-thread">${body || (err ? "" : `<p class="meta">비어 있는 스레드야.</p>`)}</div>${foot}`;
}

/** The thread's title from the cached list, else its id. */
export function ampTitle(id: string): string {
  return state.threads?.find((t) => t.id === id)?.title ?? id;
}
