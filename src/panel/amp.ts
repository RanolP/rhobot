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
/** Items (bubbles and tool-card runs) a thread view draws at first and adds per "더 보기". */
export const AMP_PAGE = 30;
export const AMP_RESULT_MAX = 4000;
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
          state = { at: Date.now(), threads: parseAmpList(stdout) };        } catch (e) {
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
  else if (Date.now() - d.at > docFresh(id)) void refreshDoc(id);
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
    // A fence the user typed may never close (a pasted snippet), and then it swallowed the rest of the thread into one
    // bubble; only fences Amp writes itself (its replies, tool results) keep a heading inside them from being a turn.
    const typed = cur?.role === "user" && !/^\*\*Tool Result/.test(cur.text.trimStart());
    const h = fence && !typed ? null : /^#{1,3}\s*(user|human|사용자|assistant|amp|ai)\s*:?\s*$/i.exec(line);
    if (h) {
      fence = false;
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
export function renderAmpThread(id: string, d: Doc, drawCalls?: (key: string, calls: AmpCall[]) => string, show = AMP_PAGE): string {
  return renderChatItems(ampItems(d.md === undefined ? [] : parseAmpTurns(d.md)), d.error, "amp", drawCalls, show);
}

/** Bubbles and tool-call folds of an outside agent's conversation (Amp, Claude cloud sessions), the newest `show` of them. */
export function renderChatItems(all: AmpItem[], error: string | undefined, key: string, drawCalls?: (key: string, calls: AmpCall[]) => string, show = AMP_PAGE): string {
  const err = error ? `<p class="meta">⚠️ ${esc(error)}</p>` : "";
  // Only the newest `show` items are drawn (a long thread's tool cards are most of the page's weight); older ones
  // load a page at a time from the button on top, like scrolling back in a chat.
  const from = Math.max(0, all.length - Math.max(1, show));
  const more = from > 0 ? `<button type="button" class="more-log" data-more-log>이전 대화 ${from}개 더 보기</button>` : "";
  const body = more + all
    .slice(from)
    .map((it, j) => [it, from + j] as const)
    .map(([it, i]) =>
      it.kind === "calls"
        ? `<details class="calls-fold" data-ev="calls:${key}:${i}"><summary>🔧 ${it.calls.length}단계</summary>${drawCalls ? drawCalls(`${key}:${i}`, it.calls) : it.calls.map((c) => `<pre>${esc(c.name)} ${esc(JSON.stringify(c.input, null, 2))}</pre>`).join("")}</details>`
        : `<div class="msg ${it.kind === "user" ? "in" : "out"}"><div class="text">${markdown(it.text)}</div></div>`,
    )
    .join("");
  return `${err}${body || (err ? "" : `<p class="meta">비어 있는 스레드야.</p>`)}`;
}

/** What a thread runs on, from its export: the model (as Amp writes it, provider/name), its effort and agent mode. */
export type AmpMeta = { model?: string; effort?: string; mode?: string };
type MetaDoc = { at: number; meta?: AmpMeta };
const metas = new Map<string, MetaDoc>();
const metaRuns = new Map<string, Promise<void>>();
let metaShapeLogged = false;

/**
 * Reads model, effort and mode out of `amp threads export` JSON leniently (its schema is not documented): every string
 * under a key of that name anywhere in the document, the last one winning, since a later turn's switch is written later.
 */
export function parseAmpMeta(json: string): AmpMeta & { keys: string[] } {
  const raw: unknown = JSON.parse(json);
  const out: AmpMeta = {};
  const want: Record<string, keyof AmpMeta> = { model: "model", modelid: "model", effort: "effort", reasoningeffort: "effort", agentmode: "mode", mode: "mode" };
  const walk = (v: unknown, depth: number) => {
    if (depth > 12 || typeof v !== "object" || v === null) return;
    if (Array.isArray(v)) return v.forEach((x) => walk(x, depth + 1));
    for (const [k, x] of Object.entries(v)) {
      const slot = want[k.toLowerCase()];
      if (slot && typeof x === "string" && x.trim() !== "" && x.length < 120) out[slot] = x.trim();
      else walk(x, depth + 1);
    }
  };
  walk(raw, 0);
  const keys = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? Object.keys(raw) : [];
  return { ...out, keys };
}

/** The model a markdown transcript last switched to ("Switched to GPT-6.1 Sol · High"), a fallback when export has none. */
export function ampSwitched(md: string): AmpMeta {
  const all = [...md.matchAll(/Switched to ([^\n·*_]+?)(?:\s*·\s*([A-Za-z]+(?: [A-Za-z]+)?))?[\s*_.)]*$/gm)];
  const last = all.at(-1);
  return last ? { model: (last[1] as string).trim(), ...(last[2] ? { effort: last[2].trim() } : {}) } : {};
}

function refreshMeta(id: string, note?: (line: string) => void): Promise<void> {
  const ongoing = metaRuns.get(id);
  if (ongoing) return ongoing;
  const run = new Promise<void>((resolve) => {
    const bin = ampBin();
    if (!bin) return resolve();
    const child = execFile(bin, ["threads", "export", id], { timeout: 30_000, maxBuffer: 64 << 20 }, (err, stdout) => {
      const prev = metas.get(id)?.meta;
      let meta = prev;
      if (!err) {
        try {
          const { keys, ...m } = parseAmpMeta(stdout);
          meta = m;
          // The export's shape is a guess: when no model turns up, say once what it holds, so the reader can be fixed.
          if (m.model === undefined && !metaShapeLogged) {
            metaShapeLogged = true;
            note?.(`panel: amp export ${id} has no model field; top-level keys: ${keys.join(", ")}`);
          }
        } catch {
          /* not JSON (an older CLI): keep the last meta, and the markdown fallback still names the model */
        }
      }
      metas.set(id, { at: Date.now(), ...(meta ? { meta } : {}) });
      resolve();
    });
    child.stdin?.end();
  }).finally(() => metaRuns.delete(id));
  metaRuns.set(id, run);
  return run;
}

/**
 * The thread's model, effort and mode: the export's, else the transcript's last switch. Never waits for the export (a
 * long thread's takes seconds): the first view goes without it and the view's next re-read has it.
 */
export function ampMeta(id: string, note?: (line: string) => void): AmpMeta {
  const m = metas.get(id);
  if (!m || Date.now() - m.at > FRESH_MS) void refreshMeta(id, note);
  const got = metas.get(id)?.meta ?? {};
  const md = docs.get(id)?.md;
  return got.model !== undefined || md === undefined ? got : { ...got, ...ampSwitched(md) };
}

/** A model as the composer foot names it: Amp's provider/name id loses its provider, the rest is kept as written. */
export const ampModelId = (model: string) => model.replace(/^[a-z-]+\//, "");

/** The thread view's header line for an Amp thread: what it runs on (mode, model, effort), when it last moved, back to the list and ampcode.com. */
export const ampHeader = (id: string, meta: AmpMeta = {}) => {
  const updated = state.threads?.find((t) => t.id === id)?.updated;
  const runs = [meta.mode && meta.mode !== meta.model ? `mode ${esc(meta.mode)}` : "", meta.model ? `<b>${esc(ampModelId(meta.model))}</b>` : "", meta.effort ? esc(meta.effort) : "", ago(updated)].filter((s) => s !== "");
  const sub = runs.length > 0 ? `<span class="agent">Amp · ${runs.join(" · ")}</span> ` : "";
  return `${sub}<span class="meta"><a href="/amp">← Amp</a> · <a href="https://ampcode.com/threads/${encodeURIComponent(id)}" target="_blank" rel="noopener">ampcode.com ↗</a></span>`;
};

/** A tool call as the rhobot chat draws one (panel.ts's ToolCall), kept structural so this file needs no import of panel.ts. */
export type AmpCall = { name: string; input: unknown; result?: { text?: string; error?: true } };
export type AmpItem = { kind: "user" | "assistant"; text: string } | { kind: "calls"; calls: AmpCall[] };

const FENCE = /```[a-z]*\n([\s\S]*?)\n```/;
const parseJson = (s: string): unknown => {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
};

/**
 * The turns as a rhobot chat shows them: the user's and Amp's words as bubbles, and Amp's tool calls ("**Tool Use:**
 * `name`" with its JSON input) joined with the results that follow them ("**Tool Result:**" with JSON whose `output`
 * is the text) into one run of steps, so a thread reads like rhobot's own log rather than escaped JSON.
 */
export function ampItems(turns: AmpTurn[]): AmpItem[] {
  const items: AmpItem[] = [];
  const pending: AmpCall[] = [];
  const run = (): AmpCall[] => {
    const last = items[items.length - 1];
    if (last?.kind === "calls") return last.calls;
    const calls: AmpCall[] = [];
    items.push({ kind: "calls", calls });
    return calls;
  };
  for (const t of turns) {
    if (t.role === "tool") {
      const call = pending.shift();
      const m = FENCE.exec(t.text);
      const v = parseJson(m?.[1] ?? t.text.replace(/^\*\*Tool Result:?\*\*.*\n?/, ""));
      const o = typeof v === "object" && v !== null ? (v as Record<string, unknown>) : undefined;
      const text = typeof o?.["output"] === "string" ? o["output"] : typeof v === "string" ? v : JSON.stringify(v, null, 2);
      const error = (typeof o?.["exitCode"] === "number" && o["exitCode"] !== 0) || o?.["is_error"] === true || typeof o?.["error"] === "string";
      const full = error && typeof o?.["error"] === "string" ? o["error"] : text;
      // A tool result (file reads, diffs) can be hundreds of KB; the fold shows the head and ampcode.com keeps the rest.
      const shown = full.length > AMP_RESULT_MAX ? `${full.slice(0, AMP_RESULT_MAX)}\n… (${full.length - AMP_RESULT_MAX}자 생략)` : full;
      const result = { text: shown, ...(error ? { error: true as const } : {}) };
      if (call) call.result = result;
      else run().push({ name: "tool_result", input: {}, result });
      continue;
    }
    if (t.role === "user") {
      items.push({ kind: "user", text: t.text });
      continue;
    }
    // An assistant turn: words, then any number of "**Tool Use:** `name`" blocks each followed by its fenced input.
    const parts = t.text.split(/^\*\*Tool Use:?\*\*\s*/m);
    const words = (parts.shift() ?? "").trim();
    if (words !== "") items.push({ kind: "assistant", text: words });
    for (const p of parts) {
      const name = /^`([^`]+)`/.exec(p)?.[1] ?? "tool";
      const m = FENCE.exec(p);
      const call: AmpCall = { name, input: m ? parseJson(m[1] as string) : {} };
      run().push(call);
      pending.push(call);
      const after = (m ? p.slice((m.index ?? 0) + m[0].length) : p.replace(/^`[^`]+`/, "")).trim();
      if (after !== "") items.push({ kind: "assistant", text: after });
    }
  }
  return items;
}

/** Sends one message to the thread on its own orb (`amp threads continue <id> -ox`); the orb keeps working after this returns. */
export function ampSend(id: string, text: string): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    const bin = ampBin();
    if (!AMP_ID.test(id)) return resolve({ ok: false, error: "Amp 스레드 id가 아니야." });
    if (!bin) return resolve({ ok: false, error: "이 맥에서 amp CLI를 찾지 못했어." });
    const child = execFile(bin, ["threads", "continue", id, "-ox", text], { timeout: 60_000, maxBuffer: 1 << 20 }, (err, _stdout, stderr) => {
      // The reply lands on the thread over the next minutes: read it often for a while instead of once a minute.
      hot.set(id, Date.now() + 15 * 60_000);
      docs.delete(id);
      resolve(err ? { ok: false, error: tail(stderr || err.message) } : { ok: true });
    });
    // amp reads piped stdin as part of the message and waits for it until it times out ("Timeout while reading from
    // stdin"): the message is the argument, so stdin is closed at once.
    child.stdin?.end();
  });
}

/** Threads a message was just sent to, until when: their view is re-read every few seconds, not once a minute. */
const hot = new Map<string, number>();
export const docFresh = (id: string) => ((hot.get(id) ?? 0) > Date.now() ? 4_000 : FRESH_MS);

/** The thread's title from the cached list, else its id. */
export function ampTitle(id: string): string {
  return state.threads?.find((t) => t.id === id)?.title ?? id;
}
