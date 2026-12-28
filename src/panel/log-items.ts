// A thread's log as the items its page draws, and how one tool call or event is worded. Data only: the server is panel.ts.
import { statSync } from "node:fs";
import type { NewsCard } from "../news/cards.ts";
import type { Event } from "../orchestrator/event.ts";
import { foldSurfaces, type Surface, type UiEntry } from "../threads/a2ui.ts";
import type { Dispatch } from "../threads/dispatches.ts";
import { deployCard, foldDeploys } from "./deploy.ts";
import type { CallGroup, EventCard, Field, FileRow, Item, Log, Part, Step, SysDetail, Tone } from "./log-types.ts";
import { readable } from "./read-marks.ts";
import { TITLE_KEYS } from "./thread-list.ts";
import { FILE_MARK, IMAGE_MARK } from "./uploads.ts";

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export const textOf = (payload: unknown): string | undefined =>
  typeof payload === "object" && payload !== null && "text" in payload && typeof payload.text === "string" ? payload.text : undefined;

const surfaceItem = (s: Surface): Item => ({ id: `ui:${s.id}`, kind: "surface", surface: s.id, rev: s.rev, ...(s.window === undefined ? {} : { window: s.window }), components: [...s.components.values()], dataModel: s.dataModel });

/** A long absolute path keeps its last three segments, so a call's card stays one line. */
const shortPath = (s: string): string => (s.startsWith("/") && s.length > 48 && !s.includes("\n") ? `…/${s.split("/").slice(-3).join("/")}` : s);
/** One tool input as key/value lines: strings as they are (clipped), anything else as JSON; at most six keys. */
export function callFields(input: unknown): { k: string; v: string }[] {
  const clip = (s: string) => (s.length > 360 ? `${s.slice(0, 360)}…` : s);
  if (typeof input !== "object" || input === null || Array.isArray(input)) return [{ k: "input", v: clip(JSON.stringify(input) ?? "") }];
  const entries = Object.entries(input as Record<string, unknown>).filter(([, v]) => v !== undefined && v !== null && v !== "");
  const fields = entries.slice(0, 6).map(([k, v]) => ({ k, v: clip(typeof v === "string" ? shortPath(v) : JSON.stringify(v) ?? "") }));
  if (entries.length > 6) fields.push({ k: "…", v: `${entries.length - 6} more` });
  return fields.length > 0 ? fields : [{ k: "input", v: "(none)" }];
}

/** What a tool call is for, in words: an icon, a sentence saying what it does, the thing it acts on, and a short preview of what it carries. */
export interface CallView { icon: string; title: string; target?: string; preview?: string }

const lines = (s: string, n: number, w = 220): string => {
  const all = s.split("\n");
  const head = all.slice(0, n).join("\n");
  return (head.length > w ? `${head.slice(0, w)}…` : head) + (all.length > n && head.length <= w ? "\n…" : "");
};
const TARGET_KEYS = ["file_path", "path", "url", "key", "repo", "query", "pattern", "label", "name", "id", "command"];

/** One tool call described by its purpose: dedicated wording for the tools rhobot uses most, a readable fallback for the rest. */
export function describeCall(name: string, input: unknown): CallView {
  const o = (typeof input === "object" && input !== null && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
  const s = (k: string): string | undefined => (typeof o[k] === "string" && (o[k] as string) !== "" ? (o[k] as string) : undefined);
  const p = (k: string) => (s(k) === undefined ? undefined : shortPath(s(k)!));
  let tool = shortTool(name);
  // One browser tool holds several steps; each still reads as its own verb (the names below are also what older conversations carry).
  if (tool === "browser_read") tool = `browser_${s("what") ?? "text"}`;
  else if (tool === "browser_act") tool = typeof o["text"] === "string" ? "browser_fill" : "browser_click";
  else if (tool === "browser_open" && s("url") === undefined) tool = "browser_view";
  switch (tool) {
    case "Read": return { icon: "📖", title: "파일 읽기", target: p("file_path"), preview: o["offset"] !== undefined ? `${o["offset"]}행부터${o["limit"] !== undefined ? ` ${o["limit"]}줄` : ""}` : undefined };
    case "Edit": return { icon: "✏️", title: o["replace_all"] ? "파일 고치기 (전부 바꾸기)" : "파일 고치기", target: p("file_path"), preview: s("new_string") === undefined ? undefined : `- ${lines(s("old_string") ?? "", 2, 120).replace(/\n/g, "\n- ")}\n+ ${lines(s("new_string")!, 3, 160).replace(/\n/g, "\n+ ")}` };
    case "Write": return { icon: "📝", title: "파일 쓰기", target: p("file_path"), preview: s("content") && lines(s("content")!, 3) };
    case "Glob": return { icon: "🗂️", title: "파일 찾기", target: s("pattern"), preview: p("path") };
    case "Grep": return { icon: "🔎", title: "코드 검색", target: s("pattern"), preview: [p("path"), s("glob")].filter(Boolean).join(" · ") || undefined };
    case "Bash": return { icon: "⌨️", title: s("description") ?? "셸 명령", target: undefined, preview: s("command") && lines(s("command")!, 3) };
    case "WebSearch": case "web_search_preview": case "parallel-search__web_search_preview": return { icon: "🌐", title: "웹 검색", target: s("query") ?? s("objective"), preview: Array.isArray(o["search_queries"]) ? (o["search_queries"] as unknown[]).join(" · ") : undefined };
    case "WebFetch": case "web_read": case "web_fetch": case "parallel-search__web_fetch": return { icon: "🌐", title: "웹 페이지 읽기", target: s("url") ?? (Array.isArray(o["urls"]) ? (o["urls"] as unknown[]).join(" ") : undefined), preview: s("question") ?? s("prompt") ?? s("objective") };
    case "mcp": return { icon: "🔌", title: "연결된 서비스 쓰기", target: s("line"), preview: o["input"] === undefined ? undefined : lines(JSON.stringify(o["input"]), 1) };
    case "send_file": return { icon: "📎", title: "파일 보내기", target: p("path") ?? s("file_name"), preview: s("caption") };
    case "react": return { icon: s("emoji") ?? "👍", title: "메시지에 반응" };
    case "progress": return { icon: "⏳", title: "진행 상황 표시", preview: s("text") && lines(s("text")!, 4) };
    case "show_ui": return { icon: "🧩", title: "UI 띄우기" };
    case "request_input": return { icon: "❓", title: "질문하기", preview: s("question") };
    case "request_decision": return { icon: "🗳️", title: "고르게 하기", preview: [s("question"), Array.isArray(o["options"]) ? (o["options"] as unknown[]).map((x) => `· ${String(x)}`).join("\n") : ""].filter(Boolean).join("\n") };
    case "schedule": {
      const other = ({ list: "예약 보기", report: "예약 결과 남기기", cancel: "예약 취소", run: "예약 지금 실행", pause: "예약 멈추기", resume: "예약 다시 켜기" } as Record<string, string>)[s("action") ?? ""];
      if (other !== undefined) return { icon: "⏰", title: other, target: s("id") ?? s("thread"), preview: s("note") };
      return { icon: "⏰", title: "알림 예약", target: s("at") ?? (s("in") ? `${s("in")} 뒤` : s("cron")), preview: s("text") };
    }
    case "memory_search": return { icon: "🧠", title: "기억 찾기", target: s("query") };
    case "memory_read": return { icon: "🧠", title: "기억 읽기", target: s("path") };
    case "memory_write": return { icon: "💾", title: "기억 남기기", target: s("path"), preview: s("description") ?? s("title") };
    case "memory_patch": return { icon: "💾", title: "기억 고치기", target: s("path") };
    case "memory_delete": return { icon: "🧠", title: "기억 지우기", target: s("path"), preview: s("why") };
    case "memory_move": return { icon: "🧠", title: "기억 옮기기" };
    case "memory_block_append": case "memory_block_replace": case "memory_block_rethink": return { icon: "📌", title: "상시 기억 고치기", target: s("label"), preview: lines(s("content") ?? s("new_content") ?? s("new_value") ?? "", 3) || undefined };
    case "recall": {
      const src = s("source");
      if (src === "threads") return { icon: "🧵", title: "스레드 목록 보기" };
      if (src === "log") return { icon: "📜", title: "로그 보기", target: s("query") };
      if (src === "memory") return { icon: "🧠", title: s("path") ? "기억 읽기" : "기억 찾기", target: s("path") ?? s("query") };
      return { icon: "🕰️", title: "지난 대화 찾기", target: s("query") ?? s("around"), preview: o["all_threads"] ? "모든 스레드" : undefined };
    }
    case "skill_read": return { icon: "📚", title: "절차 읽기", target: s("name") };
    case "skill_write": case "skill_patch": return { icon: "📚", title: "절차 고치기", target: s("name"), preview: s("description") ?? s("evidence") };
    case "agenda_add": return { icon: "🗒️", title: "할 일 남기기", target: s("what"), preview: s("why") };
    case "agenda_assess": case "agenda_close": return { icon: "🗒️", title: "할 일 판정", target: s("verdict") ?? s("status"), preview: s("note") };
    case "self_check": return { icon: "🧪", title: "타입·검사 돌리기" };
    case "self_deploy": return { icon: "🚀", title: "배포 올리기", target: s("message") };
    case "git": return { icon: "🌿", title: `git ${s("command") ?? ""}`.trim(), preview: Array.isArray(o["args"]) ? (o["args"] as unknown[]).join(" ") : undefined };
    case "lsp": return { icon: "🧭", title: "코드 탐색", target: [s("action"), s("symbol")].filter(Boolean).join(" "), preview: p("path") };
    case "log_tail": return { icon: "📜", title: "로그 보기", target: s("query") };
    // Browser steps read as a verb and its object; what came back shows under the step (see toolCallsSurface).
    case "browser_open": case "browser_navigate": return { icon: "🧭", title: "열기", target: s("url") };
    case "browser_screenshot": return { icon: "📸", title: "사진 촬영하기" };
    // The code itself is noise to the reader: the call's purpose is its object (the code stays in the input modal).
    case "browser_eval": return { icon: "🧮", title: "검사하기", target: s("purpose") ?? "페이지" };
    case "browser_click": return { icon: "👆", title: "누르기", target: s("target") };
    case "browser_fill": return { icon: "⌨️", title: "입력하기", target: s("target"), preview: s("text") };
    case "browser_snapshot": return { icon: "🌳", title: "구조 읽기" };
    case "browser_text": return { icon: "📄", title: "글 읽기" };
    case "browser_console": return { icon: "🪲", title: "콘솔 보기" };
    case "browser_view": return { icon: "📐", title: "화면 바꾸기", target: [o["width"] !== undefined ? `${o["width"]}×${o["height"] ?? ""}` : undefined, s("color_scheme")].filter(Boolean).join(" · ") || undefined };
    case "browser_close": return { icon: "✖️", title: "탭 닫기" };
    case "jira_search": return { icon: "🎫", title: "Jira 검색", target: s("jql") };
    case "jira_info": case "jira_show": case "jira_comments": return { icon: "🎫", title: "Jira 카드 읽기", target: s("key") };
    case "jira_comment_add": return { icon: "💬", title: "Jira 댓글 달기", target: s("key"), preview: s("text") && lines(s("text")!, 3) };
    case "jira_move": return { icon: "🎫", title: "Jira 상태 옮기기", target: [s("key"), s("target")].filter(Boolean).join(" → ") };
    case "github_read": case "github_tree": case "github_search": case "github_runs": return { icon: "🐙", title: tool === "github_search" ? "GitHub 검색" : tool === "github_runs" ? "GitHub Actions 확인" : "GitHub 읽기", target: [s("repo"), s("path") ?? s("query") ?? s("prefix")].filter(Boolean).join(" · ") };
    case "code_task": return { icon: "🛠️", title: "코딩 맡기기", target: s("title"), preview: s("repo") };
    case "code_review": return { icon: "🔬", title: "코드 리뷰 맡기기", target: s("repo") ? `${s("repo")}#${o["pr"] ?? ""}` : s("id") };
    case "delegate_task": return { icon: "🚩", title: "파견", target: s("title") };
    case "handoff": return { icon: "🔁", title: "새 세션으로 넘기기" };
    case "exit": return { icon: "🚪", title: "스레드 끝내기" };
  }
  // Fallback: the tool's name in words and the first argument that names what it acts on.
  const key = TARGET_KEYS.find((k) => s(k) !== undefined);
  return { icon: "🔧", title: tool.replace(/[_-]+/g, " "), target: key === undefined ? undefined : shortPath(s(key)!) };
}

/** Tools that work together on one thing (a page, the code, memory...): consecutive calls of one family read as one task. */
const FAMILIES: { test: (tool: string) => boolean; icon: string; title: string }[] = [
  { test: (t) => t.startsWith("browser_"), icon: "🧭", title: "브라우저로 살펴보기" },
  { test: (t) => ["Read", "Edit", "Write", "Glob", "Grep", "lsp", "git", "Bash", "self_check", "NotebookEdit"].includes(t), icon: "🧑‍💻", title: "코드 작업" },
  { test: (t) => /^(WebSearch|WebFetch|(parallel-search__)?web_(search_preview|fetch)|web_read|executor__parallel)$/.test(t), icon: "🌐", title: "웹 조사" },
  { test: (t) => t.startsWith("memory_") || t === "recall" || t.startsWith("skill_"), icon: "🧠", title: "기억 다루기" },
  { test: (t) => t.startsWith("jira_"), icon: "🎫", title: "Jira 작업" },
  { test: (t) => t.startsWith("github_"), icon: "🐙", title: "GitHub 읽기" },
  { test: (t) => t.startsWith("agenda_"), icon: "🗒️", title: "할 일 정리" },
  { test: (t) => t.startsWith("code_"), icon: "🛠️", title: "코딩 에이전트" },
];
const familyOf = (name: string): number => {
  const tool = shortTool(name);
  const i = FAMILIES.findIndex((f) => f.test(tool));
  return i === -1 ? -1 : i;
};

/** Consecutive calls grouped into tasks: calls of one family (or repeats of one tool outside any family) stay together. */
export function groupCalls<T extends { name: string }>(calls: T[]): T[][] {
  const groups: T[][] = [];
  const key = (c: T) => (familyOf(c.name) === -1 ? `tool:${shortTool(c.name)}` : `family:${familyOf(c.name)}`);
  for (const c of calls) {
    const last = groups[groups.length - 1];
    if (last !== undefined && key(last[0]!) === key(c)) last.push(c);
    else groups.push([c]);
  }
  return groups;
}

/** A tool call of a turn and, once it came back, its result (text cut short, the first image as a data URL). */
export interface ToolCall { name: string; input: unknown; result?: { text?: string; image?: string; error?: true } }

/**
 * What a step's result adds under it: for the browser, whose results are the point (a page's title, a measurement, a
 * picture), one short line and the screenshot as a thumbnail; an error shows for any tool. Other tools' results are
 * acknowledgements or long bodies the agent reads, not the reader.
 */
export function resultView(call: ToolCall): { result?: string; shot?: string; mark?: string; tone?: "add" | "remove" } {
  const r = call.result;
  if (r === undefined) return {};
  const line = (t: string) => { const one = t.replace(/\s+/g, " ").trim(); return one.length > 160 ? `${one.slice(0, 160)}…` : one; };
  if (r.error) return { result: `⚠ ${line(r.text ?? "실패")}` };
  if (!shortTool(call.name).startsWith("browser_")) return {};
  // A page check is read for its verdict, not its output: matched or not against the expected value, else nothing.
  if (shortTool(call.name) === "browser_eval") {
    const m = /^matched: (true|false)/.exec(r.text ?? "");
    // Just a mark right after the purpose, no words.
    return m === null ? {} : m[1] === "true" ? { mark: "✓", tone: "add" } : { mark: "✗", tone: "remove" };
  }
  const shot = r.image;
  let text = r.text;
  // What a page says comes inside markers meant for the model: the console's lines show without them, a page's own words not at all.
  const page = /^--- PAGE_CONTENT [^\n]*\n([\s\S]*?)(?:\n--- END_PAGE_CONTENT [^\n]*)?\s*$/.exec(text ?? "");
  if (page) text = (call.input as { what?: unknown } | undefined)?.what === "console" ? page[1] : undefined;
  if (text !== undefined) {
    try {
      const v = JSON.parse(text) as unknown;
      const title = typeof v === "object" && v !== null && typeof (v as { title?: unknown }).title === "string" ? (v as { title: string }).title : undefined;
      text = title ?? (typeof v === "string" ? v : JSON.stringify(v));
    } catch { /* plain text */ }
  }
  // A screenshot's text is only where the image was saved: the picture says it.
  return { ...(text === undefined || text === "" || shot !== undefined ? {} : { result: `→ ${line(text)}` }), ...(shot === undefined ? {} : { shot }) };
}

const stepOf = (c: ToolCall): Step => ({ ...describeCall(c.name, c.input), ...resultView(c), fields: callFields(c.input) });

/**
 * A turn's tool calls grouped by task: related tools called in a row (open a page, measure it, screenshot it) are one
 * group that names the task and lists its steps, each step saying what it is for.
 */
export function callGroups(calls: ToolCall[]): CallGroup[] {
  return groupCalls(calls).map((group) => {
    const at = familyOf(group[0]!.name);
    if (at === CODE_FAMILY) return codeGroup(group);
    const steps = group.map(stepOf);
    return { icon: FAMILIES[at]?.icon ?? steps[0]!.icon, title: FAMILIES[at]?.title ?? steps[0]!.title, count: steps.length, steps };
  });
}

/** The calls worth showing as one item; undefined when the turn only carried the conversation (send_message, react...). */
export function callsItem(key: string, all: ToolCall[]): Item | undefined {
  const calls = all.filter((c) => !HIDDEN_TOOLS.has(shortTool(c.name)));
  return calls.length === 0 ? undefined : { id: `calls:${key}`, kind: "calls", count: calls.length, failed: calls.filter((c) => c.result?.error).length, groups: callGroups(calls) };
}

/** A coding task and its own tool calls, as a thread's page shows it. */
export type Job = { id: string; title: string; startedAt: string; running: boolean; progress?: { at: string; text: string }; calls: ToolCall[] };
/** How many of a running task's latest calls show without opening anything. */
const JOB_RECENT = 5;
function jobItem(j: Job): Item {
  // Pictures the task looked at stay out (hundreds of KB of base64 each, sent again at every step).
  const calls = j.calls.map(({ result, ...c }): ToolCall => {
    if (result === undefined) return c;
    const { image: _image, ...rest } = result;
    return { ...c, result: rest };
  });
  return { id: `job:${j.id}`, kind: "job", title: j.title, startedAt: j.startedAt, ...(j.running ? { recent: calls.slice(-JOB_RECENT).map(stepOf), ...(j.progress === undefined ? {} : { progress: j.progress }) } : {}), count: calls.length, failed: calls.filter((c) => c.result?.error).length, groups: callGroups(calls) };
}
/** The entry a finished task's calls sit above: its last report in this stretch of the log. */
export const jobReport = (log: readonly { direction: "in" | "out"; event: Event }[], id: string): string | undefined =>
  log.findLast(({ direction, event }) => direction === "in" && event.type === "code.done" && (event.payload as { id?: unknown } | null)?.id === id)?.event.id;

/** What a running turn is on right now, in words: its last call while that has not come back. */
export function nowDoing(calls: ToolCall[]): string | undefined {
  const last = calls[calls.length - 1];
  if (last === undefined || last.result !== undefined || HIDDEN_TOOLS.has(shortTool(last.name))) return undefined;
  const v = describeCall(last.name, last.input);
  return `${v.title}${v.target === undefined ? "" : ` · ${lines(v.target, 1, 80)}`}`;
}

const CODE_FAMILY = 1;
/** What an Edit or Write does to a file: lines added and removed, and whether it adds, removes or changes. */
export function editKind(tool: string, input: Record<string, unknown>): { tone: Tone; plus: number; minus: number } {
  const count = (v: unknown) => (typeof v === "string" && v !== "" ? v.split("\n").length : 0);
  if (tool === "Write") return { tone: "add", plus: count(input["content"]), minus: 0 };
  const plus = count(input["new_string"]);
  const minus = count(input["old_string"]);
  return { tone: minus === 0 ? "add" : plus === 0 ? "remove" : "change", plus, minus };
}
/** A search's intent in words: what it is looking for, not the raw regex. */
const searchIntent = (tool: string, o: Record<string, unknown>): string => {
  const pattern = typeof o["pattern"] === "string" ? (o["pattern"] as string) : "";
  if (tool === "Glob") return pattern;
  const words = pattern.split("|").map((w) => w.replace(/\\[sbwd][*+?]?|[\\^$()[\]{}]/g, "").replace(/\.\*/g, "…").trim()).filter(Boolean);
  return words.length === 0 ? pattern : words.join(", ");
};

const obj = (v: unknown) => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/**
 * A run of code tools that only looks (searches, reads, navigation) as "코드 파악": one line per search ("찾기 a, b"),
 * reads in a row folded into one line ("읽기 a.ts, b.ts"); each line opens to the raw input.
 */
export function exploreSteps(group: ToolCall[]): Step[] {
  const steps: (Step & { reads?: string[] })[] = [];
  for (const c of group) {
    const tool = shortTool(c.name);
    const o = obj(c.input);
    if (tool === "Read" && typeof o["file_path"] === "string") {
      const path = o["file_path"] as string;
      const last = steps[steps.length - 1];
      if (last?.reads !== undefined) { if (!last.reads.includes(path)) last.reads.push(path); }
      else steps.push({ icon: "📖", title: "읽기", target: "", fields: [], reads: [path] });
    } else if ((tool === "Grep" || tool === "Glob") && typeof o["pattern"] === "string") {
      steps.push({ icon: "🔎", title: "찾기", target: searchIntent(tool, o), fields: callFields(c.input) });
    } else {
      steps.push(stepOf(c));
    }
  }
  // Reads in a row are file chips, one per file (the full paths inside).
  return steps.map(({ reads, ...s }) => reads === undefined ? s : { ...s, chips: reads.map((p) => p.slice(p.lastIndexOf("/") + 1)), fields: reads.map((p) => ({ k: "파일", v: shortPath(p) })) });
}

/**
 * A run of code tools shaped like the work: the searches say what they look for, the files touched are listed by
 * directory (read, or colored by what the edits did, with their +/- lines), and the other commands (git, shell, checks)
 * follow as steps. Each file opens its edits.
 */
function codeGroup(group: ToolCall[]): CallGroup {
  if (!group.some((c) => ["Edit", "Write", "NotebookEdit"].includes(shortTool(c.name)))) return { icon: "🔎", title: "코드 파악", count: group.length, steps: exploreSteps(group) };
  const searches: Step[] = [];
  const files = new Map<string, { read: boolean; plus: number; minus: number; tones: Set<Tone>; edits: Field[] }>();
  const others: Step[] = [];
  for (const c of group) {
    const tool = shortTool(c.name);
    const o = obj(c.input);
    const path = typeof o["file_path"] === "string" ? (o["file_path"] as string) : undefined;
    if ((tool === "Grep" || tool === "Glob") && typeof o["pattern"] === "string") {
      const scope = [typeof o["path"] === "string" ? shortPath(o["path"] as string) : undefined, typeof o["glob"] === "string" ? o["glob"] : undefined].filter(Boolean).join(" · ");
      searches.push({ icon: "🔎", title: "찾기", target: searchIntent(tool, o), fields: [...callFields(c.input), ...(scope === "" ? [] : [{ k: "범위", v: scope }])] });
    } else if (path !== undefined && (tool === "Read" || tool === "Edit" || tool === "Write")) {
      const f = files.get(path) ?? { read: false, plus: 0, minus: 0, tones: new Set<Tone>(), edits: [] };
      files.set(path, f);
      if (tool === "Read") { f.read = true; continue; }
      const k = editKind(tool, o);
      f.plus += k.plus; f.minus += k.minus; f.tones.add(k.tone);
      f.edits.push({ k: tool === "Write" ? "쓰기" : k.tone === "add" ? "추가" : k.tone === "remove" ? "삭제" : "수정", v: describeCall(c.name, c.input).preview ?? "" });
    } else {
      others.push(stepOf(c));
    }
  }
  // The tree: files grouped by directory, the directories shown relative to the deepest folder they all share.
  const paths = [...files.keys()];
  const dirOf = (p: string) => p.slice(0, p.lastIndexOf("/") + 1);
  let common = paths.length === 0 ? "" : dirOf(paths[0]!);
  for (const p of paths) while (common !== "" && !p.startsWith(common)) common = common.slice(0, common.slice(0, -1).lastIndexOf("/") + 1);
  const rootName = common.split("/").filter(Boolean).pop() ?? "";
  const dirs = new Map<string, typeof paths>();
  // Files that explain the change come first (Amp's ordered diffs): bigger edits first, tests next, files only read last.
  const weight = (p: string) => {
    const f = files.get(p)!;
    const churn = f.plus + f.minus;
    return churn === 0 ? -2 : /(^|\/)(tests?|__tests__|fixtures?)\/|\.(test|spec)\.[a-z]+$|\.lock$|-lock\.(json|yaml)$/.test(p) ? -1 : churn;
  };
  for (const p of paths.sort((a, b) => weight(b) - weight(a) || a.localeCompare(b))) {
    const rel = dirOf(p).slice(common.length);
    dirs.set(rel, [...(dirs.get(rel) ?? []), p]);
  }
  const tree = [...dirs].map(([rel, ps]) => ({
    dir: rel === "" ? `${rootName}/` : rel,
    files: ps.map((p): FileRow => {
      const f = files.get(p)!;
      const tone = f.tones.size === 0 ? undefined : f.tones.size === 1 ? [...f.tones][0]! : "change";
      return { name: p.slice(p.lastIndexOf("/") + 1), path: p, read: f.read, plus: f.plus, minus: f.minus, ...(tone === undefined ? {} : { tone }), edits: f.edits.length > 0 ? f.edits : [{ k: "읽기", v: shortPath(p) }] };
    }),
  }));
  return { icon: "🧑‍💻", title: "코드 작업", count: group.length, steps: searches, dirs: tree, after: others };
}

const LINK_KEYS = ["link", "html_url", "url"];
/** An event without text (rss.item, deploy result, schedule, code.done...) as a card: its title, the other fields as key/value lines, its link, and the raw JSON. */
export function eventCard(event: Event): EventCard {
  const payload = (typeof event.payload === "object" && event.payload !== null && !Array.isArray(event.payload) ? event.payload : { value: event.payload }) as Record<string, unknown>;
  const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
  const titleKey = TITLE_KEYS.find((k) => typeof payload[k] === "string" && (payload[k] as string).trim() !== "");
  const linkKey = LINK_KEYS.find((k) => typeof payload[k] === "string" && /^https?:\/\//.test(payload[k] as string));
  const entries = Object.entries(payload).filter(([k, v]) => k !== titleKey && k !== linkKey && v !== undefined && v !== null && v !== "");
  const fields = entries.slice(0, 8).map(([k, v]) => ({ k, v: clip(typeof v === "string" ? v : JSON.stringify(v) ?? "", 240) }));
  if (entries.length > 8) fields.push({ k: "…", v: `${entries.length - 8} more` });
  return {
    ...(titleKey ? { title: payload[titleKey] as string } : {}),
    ...(linkKey ? { link: payload[linkKey] as string } : {}),
    fields,
    raw: clip(JSON.stringify(event.payload, null, 2) ?? "", 20_000),
  };
}

/**
 * Known system events said in words instead of their type name: an icon and a sentence for the quiet line, a tone that
 * colours it, and the detail it opens to (none for an event with nothing more to show). Undefined keeps the generic
 * line with the payload card.
 */
export function sysLine(event: Event): { parts: Part[]; tone?: "ok" | "bad" | "warn"; detail?: SysDetail } | undefined {
  const p = (typeof event.payload === "object" && event.payload !== null ? event.payload : {}) as Record<string, unknown>;
  const str = (k: string) => (typeof p[k] === "string" && (p[k] as string).trim() !== "" ? (p[k] as string) : undefined);
  const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
  const sha: Part[] = str("sha") === undefined ? [] : [{ t: " · " }, { t: (str("sha") as string).slice(0, 7), as: "code" }];
  const hint = (s: string | undefined): Part[] => (s === undefined ? [] : [{ t: " · " }, { t: clip(s, 80), as: "hint" }]);
  switch (event.type) {
    case "thread.idle":
      return { parts: [{ t: p.mode === "handoff" ? "💤 쉬는 동안 새 세션으로 넘겼어" : "💤 쉬는 동안 대화를 압축했어" }] };
    case "deploy.succeeded":
      return { parts: [{ t: "🚀 배포됐어" }, ...sha], tone: "ok" };
    case "deploy.failed": {
      const stage = str("stage");
      const text = str("reason");
      const pre = str("logTail");
      return { parts: [{ t: `❌ 배포 실패${stage ? ` · ${stage}` : ""}` }, ...sha, ...hint(text)], tone: "bad", ...(text ?? pre ? { detail: { ...(text ? { text } : {}), ...(pre ? { pre } : {}) } } : {}) };
    }
    case "deploy.reviewed": {
      const list = Array.isArray(p.findings) ? p.findings.map((f) => (typeof f === "string" ? f : JSON.stringify(f))) : [];
      const round = typeof p.round === "number" ? ` · ${p.round}${typeof p.maxRounds === "number" ? `/${p.maxRounds}` : ""}차` : "";
      const verdict = p.escalated === true ? "사용자에게 넘김" : p.safe === true ? "안전" : "지적 있음";
      const text = str("summary");
      return { parts: [{ t: `🔍 AI 리뷰 · ${verdict}${round}` }, ...sha, ...(list.length > 0 ? [{ t: ` · 지적 ${list.length}개` }] : [])], tone: p.safe === true && p.escalated !== true ? "ok" : "warn", ...(text !== undefined || list.length > 0 ? { detail: { ...(text ? { text } : {}), ...(list.length > 0 ? { list } : {}) } } : {}) };
    }
    case "schedule.fired": {
      const text = str("text");
      return { parts: [{ t: "⏰ 예약" }, ...hint(text?.split("\n")[0])], ...(text && (text.length > 80 || text.includes("\n")) ? { detail: { text } } : {}) };
    }
    case "agenda.due": {
      const why = str("why");
      return { parts: [{ t: "📌 할 때가 됐어" }, ...hint(str("what"))], ...(why ? { detail: { text: why } } : {}) };
    }
    default:
      return undefined;
  }
}

/** Incoming events the user wrote; any other incoming event (deploy result, schedule, watched source) shows as a system line, not as the user's bubble. */
export const USER_TYPES = new Set(["webchat.message", "telegram.message", "user.input", "user.decision", "ui.action"]);
/** Tools that only carry the conversation itself (the message is already in the log): not listed among a turn's tool calls. */
export const HIDDEN_TOOLS = new Set(["start_message", "send_message", "react", "handoff"]);

/**
 * Passing the thread to a new session is a state, not a step to inspect: one status line instead of a step,
 * running until it came back or the thread moved on (the next session's events follow).
 */
export function handoffItem(key: string, calls: ToolCall[], movedOn: boolean): Item | undefined {
  const h = calls.find((c) => shortTool(c.name) === "handoff");
  return h === undefined ? undefined : { id: `handoff:${key}`, kind: "handoff", state: h.result?.error ? "failed" : h.result !== undefined || movedOn ? "done" : "running" };
}

/**
 * A reaction the thread sent is drawn as a reaction, a badge on the message it answers: the user message with the same
 * messageId or event id (the web chat has no message ids), else the nearest user message before it. Returns the badges per event id
 * and the reaction events themselves, which then get no row of their own.
 */
export function reactionsOf(log: { direction: "in" | "out"; event: Event }[]): { on: Map<string, string[]>; consumed: Set<string> } {
  const on = new Map<string, string[]>();
  const consumed = new Set<string>();
  log.forEach(({ direction, event }, i) => {
    const p = event.payload as { emoji?: unknown; messageId?: unknown } | null;
    if (direction !== "out" || event.type !== "reaction" || typeof p?.emoji !== "string") return;
    const users = log.slice(0, i).filter((x) => x.direction === "in" && USER_TYPES.has(x.event.type));
    const target = users.find((x) => x.event.id === p.messageId || (x.event.payload as { messageId?: unknown } | null)?.messageId === p.messageId) ?? users[users.length - 1];
    if (target === undefined) return;
    consumed.add(event.id);
    const list = on.get(target.event.id) ?? [];
    if (!list.includes(p.emoji)) list.push(p.emoji);
    on.set(target.event.id, list);
  });
  return { on, consumed };
}
/** mcp__server__name → name; built-in names stay as they are. */
export const shortTool = (name: string): string => /^mcp__.+?__(.+)$/.exec(name)?.[1] ?? name;

const IMAGE_MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
/** The local image files an event of the log shows: a sent image (send_file with a path) or the ones pasted into a message. */
export function eventImages(direction: "in" | "out", event: Event): { path: string; mime: string }[] {
  const p = event.payload as { path?: unknown; text?: unknown } | null;
  const paths = direction === "out"
    ? event.type === "file" && typeof p?.path === "string" ? [p.path] : []
    : event.type === "webchat.message" && typeof p?.text === "string" ? [...p.text.matchAll(IMAGE_MARK)].map((m) => m[1] as string) : [];
  return paths.flatMap((path) => {
    const mime = IMAGE_MIME[(path.split(".").pop() ?? "").toLowerCase()];
    try {
      return mime !== undefined && statSync(path).size <= 20_000_000 ? [{ path, mime }] : [];
    } catch {
      return [];
    }
  });
}

/** The file a send_file event carries, to download: its written content, or the local file at its path while that is still there. */
export function eventFile(direction: "in" | "out", event: Event): { name: string; path?: string; content?: string } | undefined {
  const p = event.payload as { path?: unknown; content?: unknown; fileName?: unknown } | null;
  if (direction !== "out" || event.type !== "file" || p === null) return undefined;
  const named = typeof p.fileName === "string" ? p.fileName : undefined;
  if (typeof p.content === "string") return { name: named ?? "file.txt", content: p.content };
  if (typeof p.path !== "string") return undefined;
  try {
    return statSync(p.path).isFile() ? { name: named ?? p.path.split("/").pop() ?? "file", path: p.path } : undefined;
  } catch {
    return undefined;
  }
}

/** What a browser plays. A .mov is served as the mp4 it nearly is: under its own type Firefox does not try. */
const VIDEO_MIME: Record<string, string> = { mp4: "video/mp4", m4v: "video/mp4", mov: "video/mp4", webm: "video/webm" };
export const videoMime = (path: string | undefined): string | undefined => VIDEO_MIME[(path?.split(".").pop() ?? "").toLowerCase()];

/**
 * The threads whose questions this conversation shows: its own, and those of other threads whose messages were also
 * recorded here (a mail or feed thread speaking to the user in their main conversation), so the answer buttons sit there too.
 */
export function askedHere(log: readonly { direction: "in" | "out"; event: Event }[], self: string): Set<string> {
  const ids = new Set([self]);
  for (const { direction, event } of log) if (direction === "out" && event.threadId !== undefined) ids.add(event.threadId);
  return ids;
}

/** The day in Korea (UTC+9 all year); asking for it by the zone's name loads the locale data, 15 ms the first time. */
const dayKey = (at: Date) => new Date(at.getTime() + 9 * 3_600_000).toISOString().slice(0, 10);
const SAFE_ID = /^[A-Za-z0-9_-]+$/;

/** The cards a card news message carries; none for any other message. */
export const cardsOf = (e: Event): NewsCard[] => {
  const cards = (e.payload as { cards?: unknown } | null)?.cards;
  return Array.isArray(cards) ? (cards as NewsCard[]) : [];
};

/**
 * A thread's log as the items its page draws: what came in, what the thread said, and under each entry that started a turn
 * that turn's tool calls and surfaces. Data only; tail cuts it to the latest entries and more says how many were left out.
 * view.marks: this thread keeps a read mark, so rhobot's own messages say they can be unread.
 */
export function logItems(log: { direction: "in" | "out"; event: Event; importedFrom?: string }[], tools: Map<string, ToolCall[]> = new Map(), ui: UiEntry[] = [], view?: { id: string; title: (threadId: string) => string; marks?: boolean; cardsSeen?: Readonly<Record<string, number>>; jobs?: readonly Job[] }, tail?: number): { log: Item[]; more: number } {
  const surfaces = foldSurfaces(ui);
  const known = new Set(log.map(({ event }) => event.id));
  const reactions = reactionsOf(log);
  // A long thread sends only its latest entries; the page asks for a longer tail to see the rest.
  const from = tail === undefined ? 0 : Math.max(0, log.length - tail);
  // Whether the next session has started after an entry: that is when its handoff is complete.
  let lastContinue = -1;
  log.forEach((x, i) => { if (x.event.type === "thread.continue") lastContinue = i; });
  const items: Item[] = [];
  const ids = new Set<string>();
  // The page keeps a row per id, so an id never repeats (the same event can sit in a log twice, sent and received).
  const push = (item: Item | undefined) => {
    if (item === undefined) return;
    let id = item.id;
    for (let n = 2; ids.has(id); n++) id = `${item.id}#${n}`;
    ids.add(id);
    items.push(id === item.id ? item : { ...item, id });
  };
  const ref = (id: string) => ({ id, title: view?.title(id) ?? id });
  const jobs = view?.jobs ?? [];
  const doneAt = new Map(jobs.filter((j) => !j.running && j.calls.length > 0).map((j) => [jobReport(log, j.id), j]));
  let lastDay = "";
  log.slice(from).forEach(({ direction, event, importedFrom }, k) => {
    const at = new Date(event.createdAt).toISOString();
    // A date rule where the log crosses into a new day (KST) and above its first entry, before whatever that entry shows.
    const show = (item: Item | undefined) => {
      if (item === undefined) return;
      const day = dayKey(new Date(at));
      if (day !== lastDay) push({ id: `day:${day}`, kind: "day", at });
      lastDay = day;
      push(item);
    };
    if (!reactions.consumed.has(event.id)) {
      const job = doneAt.get(event.id);
      if (job !== undefined) show(jobItem(job));
      show(entryItem(direction, event, at));
      const calls = tools.get(event.id) ?? [];
      show(callsItem(event.id, calls));
      show(handoffItem(event.id, calls, lastContinue > from + k));
    }
    for (const s of surfaces) if (s.anchor === event.id) show(surfaceItem(s));

    function entryItem(dir: "in" | "out", e: Event, when: string): Item | undefined {
      const payload = (typeof e.payload === "object" && e.payload !== null ? e.payload : {}) as Record<string, unknown>;
      const text = textOf(e.payload);
      // An entry copied in from another thread's history (thread_import) says where it was moved from.
      const moved = importedFrom !== undefined && SAFE_ID.test(importedFrom) ? importedFrom : undefined;
      if (dir === "in" && !USER_TYPES.has(e.type)) {
        // The new session's start is what the handoff line above already says: only its turn's steps show.
        if (e.type === "thread.continue") return undefined;
        // A context-fill mark is a place in the conversation, not news.
        if (e.type === "usage.threshold" && typeof payload["ratio"] === "number") return { id: e.id, kind: "usage", at: when, ratio: payload["ratio"] };
        const base = { id: e.id, kind: "sys" as const, at: when, type: e.type, ...(moved === undefined ? {} : { moved: ref(moved) }) };
        const title = typeof payload["title"] === "string" && payload["title"] !== "" ? payload["title"] : undefined;
        const body = text === undefined ? { event: eventCard(e) } : { text };
        // A dispatch's report links back to its child page (its steps and instructions).
        const child = e.type === "task.done" ? payload["id"] : undefined;
        if (typeof child === "string" && SAFE_ID.test(child)) return { ...base, from: { id: child, title: title ?? child }, parts: [], ...body };
        const said = sysLine(e);
        if (said !== undefined) return { ...base, ...said };
        return { ...base, parts: [{ t: e.type }, ...(title === undefined ? [] : [{ t: " · " }, { t: title, as: "hint" as const }])], ...body };
      }
      const count = eventImages(dir, e).length;
      const images = Array.from({ length: count }, (_, i) => `/api/threads/${encodeURIComponent(view?.id ?? "")}/image?ev=${encodeURIComponent(e.id)}&i=${i}`);
      // Attachments ride in the text as [이미지: path] and [파일: path (n bytes)] lines; the bubble shows them below the words.
      const files = dir === "in" && text !== undefined ? [...text.matchAll(FILE_MARK)].map((m) => /\[파일: (.+?) \(\d+ bytes\)/.exec(m[0])?.[1]?.split("/").pop() ?? "파일") : [];
      const sent = count > 0 ? undefined : eventFile(dir, e);
      const at = (route: string) => `/api/threads/${encodeURIComponent(view?.id ?? "")}/${route}?ev=${encodeURIComponent(e.id)}`;
      const download = sent === undefined ? undefined : { name: sent.name, href: at("file"), ...(videoMime(sent.path) === undefined ? {} : { video: at("video"), still: at("still"), stream: `/api/threads/${encodeURIComponent(view?.id ?? "")}/hls/${encodeURIComponent(e.id)}/master.m3u8` }) };
      let words = download !== undefined ? (typeof payload["caption"] === "string" ? payload["caption"] : "") : text ?? (count > 0 && typeof payload["caption"] === "string" ? payload["caption"] : undefined);
      if (dir === "in" && words !== undefined) words = (count > 0 ? words.replace(IMAGE_MARK, "") : words).replace(FILE_MARK, "");
      // Another thread's message shown here (a mail thread asking in the main conversation) links to where it came from.
      const other = moved ?? (view !== undefined && dir === "out" && e.threadId !== undefined && e.threadId !== view.id && SAFE_ID.test(e.threadId) ? e.threadId : undefined);
      // A self-deploy approval is not something rhobot says: it is a review card, set apart from the conversation.
      const deploy = dir === "out" && words !== undefined ? deployCard(words) : undefined;
      // The week's card news is one message: here its cards are drawn, elsewhere its text lists them.
      const list = dir === "out" ? cardsOf(e) : [];
      const cards = list.length > 0 ? { list, seen: view?.cardsSeen?.[e.id] ?? 0 } : undefined;
      return {
        id: e.id, kind: "msg", side: dir, ...(view?.marks === true && readable({ direction: dir, event: e, ...(importedFrom === undefined ? {} : { importedFrom }) }) ? { said: true as const } : {}), at: when, type: e.type, format: dir === "out" ? "telegram" : "user", images, files, ...(download === undefined ? {} : { download }), reacts: reactions.on.get(e.id) ?? [],
        ...(deploy !== undefined ? { deploy } : cards !== undefined ? { cards } : words !== undefined ? { text: words } : count > 0 ? {} : { event: eventCard(e) }),
        ...(other === undefined ? {} : { origin: { ...ref(other), moved: moved !== undefined } }),
      };
    }
  });
  for (const s of surfaces) if (s.anchor === undefined || !known.has(s.anchor)) push(surfaceItem(s));
  for (const j of jobs) if (j.running) push(jobItem(j));
  return { log: foldDeploys(items), more: from };
}

/**
 * A dispatch (파견) as a child thread's page: the sending thread's instructions on the right (it is this child's "user"),
 * the fork's steps, and its report on the left; while it runs, only that it is working (the fork's steps show once it ends).
 */
export function dispatchLog(d: Dispatch, calls: ToolCall[]): Log {
  const say = (id: string, side: "in" | "out", at: string, text: string): Item => ({ id, kind: "msg", side, at, text, format: side === "in" ? "user" : "telegram", images: [], files: [], reacts: [] });
  const ask = say("ask", "in", d.startedAt, d.instructions);
  if (d.finishedAt === undefined) return { log: [ask], more: 0, busy: true, now: "파견 중" };
  const steps = callsItem(d.id, calls);
  const report = say("report", "out", d.finishedAt, d.ok === false ? `⚠ ${d.text ?? "실패"}` : (d.text ?? ""));
  return { log: [ask, ...(steps === undefined ? [] : [steps]), report, { id: "end", kind: "note", text: "파견이 끝나 결과를 보낸 스레드로 돌려줬어." }], more: 0, busy: false };
}
