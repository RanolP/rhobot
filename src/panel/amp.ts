import { execFile } from "node:child_process";
import { cliBin } from "../config/paths.ts";

/**
 * The user's Amp threads (ampcode.com), listed on the panel's Amp page through the signed-in `amp` CLI
 * (`amp threads list --json`), so rhobot never holds Amp's credentials. The list is cached and refreshed in the
 * background: the page polls, and a poll must not start a CLI run each time.
 */
export type AmpThread = { id: string; title: string; updated?: string };
type State = { at: number; threads?: AmpThread[]; error?: string };

const FRESH_MS = 60_000;
let state: State = { at: 0 };
let running: Promise<void> | undefined;

const ampBin = () => cliBin("amp");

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
  return out;
}

function refresh(): Promise<void> {
  running ??= new Promise<void>((resolve) => {
    const bin = ampBin();
    if (!bin) {
      state = { at: Date.now(), error: "이 맥에서 amp CLI를 찾지 못했어." };
      return resolve();
    }
    execFile(bin, ["threads", "list", "--json", "--limit", "40", "--no-color"], { timeout: 20_000, maxBuffer: 8 << 20 }, (err, stdout, stderr) => {
      if (err) state = { at: Date.now(), ...(state.threads ? { threads: state.threads } : {}), error: (stderr || err.message).trim().split("\n").slice(-3).join(" ") };
      else {
        try {
          state = { at: Date.now(), threads: parseAmpList(stdout) };
        } catch (e) {
          state = { at: Date.now(), ...(state.threads ? { threads: state.threads } : {}), error: `amp threads list 출력이 JSON이 아니야: ${(e as Error).message}` };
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

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

function ago(at: string | undefined): string {
  const t = at === undefined ? NaN : Date.parse(at);
  if (Number.isNaN(t)) return "";
  const m = Math.max(0, Math.floor((Date.now() - t) / 60_000));
  return m < 1 ? "방금" : m < 60 ? `${m}분 전` : m < 1440 ? `${Math.floor(m / 60)}시간 전` : `${Math.floor(m / 1440)}일 전`;
}

/** The Amp page: newest first, each thread a link that opens it on ampcode.com. */
export function renderAmp(s: State): string {
  const err = s.error ? `<p class="meta">⚠️ ${esc(s.error)}</p>` : "";
  const list = s.threads ?? [];
  if (list.length === 0) return err || `<p class="meta">Amp 스레드가 없어.</p>`;
  const rows = [...list]
    .sort((a, b) => (b.updated ?? "").localeCompare(a.updated ?? ""))
    .map((t) => `<li><a href="https://ampcode.com/threads/${encodeURIComponent(t.id)}" target="_blank" rel="noopener"><span class="tt">${esc(t.title)}</span></a> <span class="meta">${esc(ago(t.updated))}</span></li>`)
    .join("");
  return `${err}<ul class="tree amp-threads">${rows}</ul>`;
}
