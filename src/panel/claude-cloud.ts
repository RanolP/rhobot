import type { RemoteSession } from "../relay/remote.ts";
import { AMP_PAGE, AMP_RESULT_MAX, type AmpCall, type AmpItem, type CallsOf, chatLog } from "./amp.ts";
import type { HeadPart, Log } from "./log-types.ts";

/**
 * The Claude Code cloud sessions rhobot started (remote_task, src/relay/remote.ts) inside the panel, like the Amp threads:
 * the list as sidebar rows, one session's conversation as chat bubbles, and a message sent into it with the claude CLI
 * (`claude -p <text> --cloud <id>`). The conversation is what the session's own hooks pushed through the relay; nothing here
 * reads claude.ai or touches a claude.ai credential (there is no documented API to read a cloud session from outside).
 */
export { REMOTE_ID as CC_ID } from "../relay/remote.ts";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

const STATUS: Record<string, string> = { running: "진행 중", done: "끝남", failed: "실패" };
const statusOf = (s: RemoteSession) => STATUS[s.status ?? "running"] ?? s.status ?? "";
const updatedOf = (s: RemoteSession) => s.updated ?? s.doneAt ?? s.at;

/** The sidebar rows (the Amp row shape). */
export const ccRows = (list: RemoteSession[]) => list.map((s) => ({ id: s.id, title: s.title, status: statusOf(s), updated: updatedOf(s) }));

type Block = Record<string, unknown>;
const blocks = (content: unknown): Block[] => (typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? (content.filter((b) => typeof b === "object" && b !== null) as Block[]) : []);
const resultText = (content: unknown): string =>
  typeof content === "string" ? content : blocks(content).map((b) => (typeof b["text"] === "string" ? b["text"] : b["type"] === "image" ? "[이미지]" : "")).filter((s) => s !== "").join("\n");

/**
 * Transcript lines (oldest first; a Claude Code transcript JSONL object each, or a stream-json event under `payload`) as chat
 * items: the user's text and Claude's text are bubbles, and Claude's tool_use blocks joined with the tool_result blocks that
 * answer them (by id) are one run of steps, as a rhobot thread draws its own.
 */
export function ccItems(lines: unknown[]): AmpItem[] {
  const items: AmpItem[] = [];
  const calls = new Map<string, AmpCall>();
  const runOf = (): AmpCall[] => {
    const last = items[items.length - 1];
    if (last?.kind === "calls") return last.calls;
    const list: AmpCall[] = [];
    items.push({ kind: "calls", calls: list });
    return list;
  };
  for (const e of lines) {
    if (typeof e !== "object" || e === null) continue;
    const p = ((e as { payload?: unknown }).payload ?? e) as { type?: unknown; message?: { content?: unknown }; parent_tool_use_id?: unknown; isMeta?: unknown; isSidechain?: unknown };
    if (p.type !== "user" && p.type !== "assistant") continue;
    // A subagent's own turns stay inside its Task call, as in the CLI.
    if (typeof p.parent_tool_use_id === "string" || p.isMeta === true || p.isSidechain === true) continue;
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

function ago(at: string | undefined): string {
  const t = at === undefined ? NaN : Date.parse(at);
  if (Number.isNaN(t)) return "";
  const m = Math.max(0, Math.floor((Date.now() - t) / 60_000));
  return m < 1 ? "방금" : m < 60 ? `${m}분 전` : m < 1440 ? `${Math.floor(m / 60)}시간 전` : `${Math.floor(m / 1440)}일 전`;
}

/** The list page: newest first, each a link that opens the conversation here. */
export function renderCc(list: RemoteSession[]): string {
  if (list.length === 0) return `<p class="meta">rhobot이 띄운 Claude 클라우드 세션이 아직 없어.</p>`;
  const rows = list.map((t) => `<li><a href="/cc/${encodeURIComponent(t.id)}"><span class="tt">${esc(t.title)}</span></a> <span class="meta">${esc([statusOf(t), ago(updatedOf(t))].filter(Boolean).join(" · "))}</span></li>`).join("");
  return `<ul class="tree amp-threads">${rows}</ul>`;
}

/** One session: its pushed conversation, then its report when it finished. */
export function ccLog(s: RemoteSession, lines: unknown[], callsOf: CallsOf, show = AMP_PAGE): Log {
  const items = ccItems(lines);
  if (s.report !== undefined) items.push({ kind: "assistant", text: `**보고 (${statusOf(s)})**${s.branch ? ` · 브랜치 \`${s.branch}\`` : ""}\n\n${s.report}` });
  if (items.length === 0) return { log: [{ id: "empty", kind: "note", text: "아직 세션이 보낸 대화가 없어. 세션 훅이 첫 턴을 마치면 보여." }], more: 0, busy: false };
  return chatLog(items, callsOf, undefined, show);
}

/** The view's header: back to the list, status and last activity, and claude.ai. */
export function ccHeader(s: RemoteSession): HeadPart[] {
  const parts = [statusOf(s), ago(updatedOf(s))].filter((x) => x !== "").map((t) => ({ t }));
  return [{ t: "← Claude", href: "/cc" }, ...parts, ...(s.url?.startsWith("http") ? [{ t: "claude.ai ↗", href: s.url }] : [])];
}
