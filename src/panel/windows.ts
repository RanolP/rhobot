/**
 * The windows rhobot's tools are used in, each declared once: which tools belong to it, how it looks and what its calls are
 * called. A new window is one more entry here; its place on the canvas, its color, its icon and its way into the window
 * list follow from it. Pure data and functions only: the app bundles this file too.
 */
import { words } from "../sandbox/mcpcli.ts";
import { placeOf, readLine } from "./tool-fs.ts";

/**
 * How a call reads: what it does, the arguments that name what it does that to, and one that says more under it. An
 * argument is a path into them ("input.query"); one that holds ids is said by the names those were seen under.
 */
export type Say = readonly [verb: string | ((args: Record<string, unknown>) => string), of?: readonly string[], note?: readonly string[]];
/**
 * view: feed, the calls as typed with what came back; log, a line for each saying what was done to what; or one of its own.
 * tools: what is used here, by its place in the toolbox (tool-fs.ts): one tool, or a whole folder ("jira/*"). A tool's own
 * line goes before its folder's, whichever window that is in. null: worded as in the chat.
 */
type Spec = { name: string; icon: string; color: string; view: "feed" | "log" | "screen" | "docs" | "toolbox"; tools: Record<string, Say | null> };

const by = (key: string, says: Record<string, string>, otherwise: string) => (args: Record<string, unknown>) => says[String(args[key])] ?? otherwise;
const SCHEDULE = by("action", { list: "예약 보기", report: "예약 결과", cancel: "예약 취소", run: "예약 바로 실행", pause: "예약 멈춤", resume: "예약 다시 켬" }, "예약");
const VERDICT = by("verdict", { act: "지금 함", observe: "더 알아봄", wait: "아직 아님", satisfied: "이미 됨", invalidated: "필요 없어짐" }, "판정");
const DRIVE_UPDATE = (args: Record<string, unknown>) => (args["parentId"] !== undefined ? "옮기기" : args["title"] !== undefined ? "이름 바꾸기" : "파일 설정 바꾸기");

const DECLARED = {
  editor: { name: "편집기", icon: "M4 20h4L19 9l-4-4L4 16zM13 7l4 4", color: "#8cc4ff", view: "feed", tools: { Read: null, Edit: null, Write: null, NotebookEdit: null, Grep: null, Glob: null, "self/lsp": null } },
  terminal: { name: "터미널", icon: "M4 17l6-5-6-5M12 19h8", color: "#9fb0d0", view: "feed", tools: { Bash: null, "self/code_run": ["스크립트 돌리기"] } },
  repo: {
    name: "저장소", icon: "M7 4v11M7 15a2.500 2.500 0 1 0 0 5 2.500 2.500 0 0 0 0-5M17 4a2.500 2.500 0 1 0 0 5 2.500 2.500 0 0 0 0-5M17 9c0 5-10 3-10 7", color: "#ff9f8a", view: "log",
    tools: { "self/git": null, "github/read": ["GitHub 읽기", ["repo", "path"]], "github/tree": ["GitHub 폴더", ["repo", "prefix"]], "github/search": ["GitHub 검색", ["repo", "query"]], "github/runs": ["Actions 확인", ["repo", "run"]], "github/issues": ["GitHub 이슈", ["repo", "query"]], "github/*": null },
  },
  ship: {
    name: "검사·배포", icon: "M12 3c4 3 5 7 4 12H8C7 10 8 6 12 3M8 12l-3 4 3 1M16 12l3 4-3 1M12 18v3", color: "#9be37a", view: "log",
    tools: { "deploy/self_check": ["검사"], "deploy/self_deploy": ["배포 올리기", ["message"]], "deploy/self_deploy_withdraw": ["배포 거두기", ["why"]], "deploy/self_rm": ["파일 지우기", ["paths"]], "deploy/self_move": ["코드 옮기기", ["from", "to"]], "deploy/review_bench": ["리뷰어 시험"], "deploy/prompt_bench": ["지침 전후 비교"],"deploy/*": null },
  },
  browser: { name: "브라우저", icon: "M3 5h18v14H3zM3 9.500h18M6.500 7.200h.01", color: "#7fe3c0", view: "screen", tools: { "browser/*": null } },
  desktop: {
    name: "맥 화면", icon: "M3 4h18v12H3zM8 20h8M12 16v4", color: "#6fd6e8", view: "log",
    tools: { "desktop/cua": ["앱 조작", ["tool", "args.app"]], "desktop/ego_browser": ["내 브라우저 조작", ["args"]], "desktop/discord_desktop_read": ["디스코드 읽기", ["channels.match"]], "desktop/device_run": ["기기 실행", ["name"]], "desktop/*": null },
  },
  web: {
    name: "자료 찾기", icon: "M10.500 4a6.500 6.500 0 1 0 0 13 6.500 6.500 0 0 0 0-13M15.500 15.500L21 21", color: "#ffe07a", view: "feed",
    tools: { "web/*": null, "parallel-search/*": null, "executor/parallel": ["웹 검색", ["calls.input.input.objective", "input.input.objective"]], "x/search": ["X 검색", ["queries"]], "x/bookmarks": ["북마크 보기", ["query"]], "x/bookmark_edit": ["북마크 고치기", ["action"]], "x/*": null },
  },
  memory: { name: "기억", icon: "M5 4h12a2 2 0 0 1 2 2v14H7a2 2 0 0 1-2-2zM9 8h6M9 12h6", color: "#b9a2ff", view: "docs", tools: { "memory/*": null, "skill/*": null } },
  plan: {
    name: "예정", icon: "M4 6h16v14H4zM4 10.500h16M8 3v4M16 3v4M12 13v3l2 1", color: "#ffc1dc", view: "log",
    tools: {
      "agenda/add": ["할 일 남김", ["what"], ["due", "condition"]], "agenda/assess": [VERDICT, ["id"], ["note"]], "agenda/close": [by("status", { done: "끝냄", dropped: "그만둠" }, "닫음"), ["id"], ["note"]], "agenda/list": ["할 일 보기", ["query"]], "agenda/*": null,
      "schedule/schedule": [SCHEDULE, ["id", "at", "in", "cron", "after"], ["text", "note"]],
      "watch/add": ["지켜보기", ["title", "url"], ["note"]], "watch/remove": ["그만 지켜보기", ["url"]], "watch/list": ["지켜보는 것 보기"], "watch/*": null,
      "fastmail/search_events": ["일정 찾기", ["query", "after", "before"]], "fastmail/create_event": ["일정 넣기", ["title"], ["start"]], "fastmail/compose_event": ["일정 초안", ["title"], ["start"]], "fastmail/update_event": ["일정 고치기", ["title", "id"]], "fastmail/delete_event": ["일정 지우기", ["id"]], "fastmail/rsvp_event": ["초대에 답하기", ["id"]], "fastmail/list_calendars": ["캘린더 보기"],
      "las/calendar_list_events": ["회사 일정 보기", ["from", "to"]],
    },
  },
  mail: {
    name: "메일", icon: "M3 6h18v13H3zM3 7l9 7 9-7", color: "#a9d8ff", view: "log",
    tools: { "fastmail/search_email": ["찾기", ["query"]], "fastmail/read_email": ["읽기", ["id"]], "fastmail/read_thread": ["주고받은 글 읽기", ["id"]], "fastmail/archive_email": ["보관", ["ids"]], "fastmail/delete_email": ["휴지통으로", ["ids"]], "fastmail/update_email": ["표시 바꾸기", ["ids"]], "fastmail/draft_email": ["초안 쓰기", ["subject"]], "fastmail/read_attachment": ["첨부 읽기", ["name"]], "fastmail/*": null, "mail/unsubscribe": ["수신 거부", ["ids"]], "mail/*": null },
  },
  gdrive: {
    name: "드라이브", icon: "M9 4h6l6 11-3 5H6l-3-5zM9 4l6 11M3 15h18", color: "#c8e06a", view: "log",
    tools: {
      "drive/search_files": ["찾기", ["query"]], "drive/list_recent_files": ["최근 파일 보기"], "drive/read_file_content": ["읽기", ["fileId"]], "drive/download_file_content": ["내려받기", ["fileId"]], "drive/get_file_metadata": ["파일 정보 보기", ["fileId"]], "drive/get_file_permissions": ["공유 상태 보기", ["fileId"]],
      "drive/create_file": ["만들기", ["title"]], "drive/copy_file": ["복사", ["fileId"], ["title"]], "drive/update_file": [DRIVE_UPDATE, ["fileId"], ["title"]], "drive/upload_file_revision": ["새 판 올리기", ["fileId"]], "drive/share_file": ["공유", ["fileId"]], "drive/trash_file": ["휴지통으로", ["fileId"]], "drive/*": null,
    },
  },
  work: {
    name: "회사 일", icon: "M3 8h18v12H3zM9 8V5h6v3M3 13h18", color: "#d7c39a", view: "log",
    tools: {
      "jira/search": ["Jira 검색", ["jql"]], "jira/show": ["Jira 카드 읽기", ["key"]], "jira/comment_add": ["Jira 댓글", ["key"]], "jira/move": ["Jira 상태 옮기기", ["key", "target"]], "jira/*": null,
      "scrum/scrum": ["스크럼", ["action"]], "las/get_daily_scrum": ["제출한 스크럼 보기", ["date"]], "las/submit_daily_scrum": ["스크럼 제출"], "las/*": null,
      "slack/search": ["Slack 검색", ["query"]], "slack/read": ["Slack 읽기", ["url", "channel"]], "slack/*": null,
    },
  },
  jobs: {
    name: "맡긴 일", icon: "M12 4v5M12 9H6v5M12 9h6v5M4 14h4v5H4zM16 14h4v5h-4zM10 2.500h4v3h-4z", color: "#ff9ec4", view: "log",
    tools: {
      "thread/delegate_task": ["조사 맡김", ["title"]], "thread/split_thread": ["따로 떼어 냄", ["title"]], "thread/thread_import": ["가져옴", ["thread"]], "thread/remote_task": ["클라우드에 맡김", ["title"]], "thread/*": null,
      "code/task": ["코딩 맡김", ["title"], ["repo"]], "code/send": ["이어 시킴", ["id"]], "code/status": ["진행 보기", ["id"]], "code/review": ["리뷰 맡김", ["id", "repo", "pr"]], "code/ship": ["PR 올리기", ["title", "id"]], "code/serve": ["개발 서버", ["id"], ["command"]], "code/stop": ["멈춤", ["id"]], "code/*": null,
    },
  },
  tools: { name: "도구함", icon: "M3 9h18v10H3zM9 9V5h6v4M3 13h18", color: "#ffab6b", view: "toolbox", tools: {} },
} as const satisfies Record<string, Spec>;

/** The windows a desk can have. A call belongs to one at most. */
export type WorkApp = keyof typeof DECLARED;
export const WINDOWS: Readonly<Record<WorkApp, Spec>> = DECLARED;
export const WORK_APPS = Object.keys(DECLARED) as WorkApp[];

/** What was said to the user or shown to them is in the chat: no window has it. The same tools do have ways to speak to others. */
const IN_CHAT = /^(?:chat\/(?!send_to_chat$|send_blocks$|telegram_|work_share$)|thread\/(?:exit|handoff)$)/;
const HOMES = new Map(WORK_APPS.flatMap((app) => Object.entries(WINDOWS[app].tools).map(([path, say]) => [path, { app, say }] as const)));
const homeOf = (path: string) => HOMES.get(path) ?? HOMES.get(`${path.split("/")[0]}/*`);

/** What a code search looks for; undefined for any other call. */
export function searchOf(tool: string, input: Record<string, unknown>): string | undefined {
  if (tool === "Grep" || tool === "Glob") return typeof input["pattern"] === "string" ? input["pattern"] : undefined;
  if (tool !== "git" || input["command"] !== "grep" || !Array.isArray(input["args"])) return undefined;
  return input["args"].find((a): a is string => typeof a === "string" && !a.startsWith("-"));
}

const SETUP = new Set(["cd", "export", "echo", "printf", "date", "true", "set", "source", ".", "command", "which", "readlink", "pwd", "sleep", "mkdir", "unset", "wait", "exit"]);
const LOOKS = new Set(["cat", "head", "tail", "grep", "rg", "ls", "find", "sed", "nl", "wc", "tree", "diff", "stat", "file"]);
const RUNNERS = new Set(["pnpm", "npm", "yarn", "bun", "npx", "cargo", "go", "make", "just", "lake", "gradle", "./gradlew"]);
const CHECKS = /^(?:test|check|lint|typecheck|type-check|build|clippy|tsc|vitest|jest|eslint|biome|playwright|pytest)(?::[\w:-]+)?$/;

/** A shell line's commands, each only as far as its first pipe: what comes after filters its output. Here-documents are left out. */
function commandsIn(line: string): string[] {
  const text = line.replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\n|$)/g, "$3").replace(/\\\n/g, " ");
  const out: string[] = [];
  let cur = "";
  let quote: string | undefined;
  let piped = false;
  const end = () => {
    if (cur.trim() !== "") out.push(cur.trim());
    cur = "";
    piped = false;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    const two = text.slice(i, i + 2);
    if (quote !== undefined) {
      if (c === quote) quote = undefined;
    } else if (c === "'" || c === '"') quote = c;
    else if (c === "\n" || c === ";") { end(); continue; }
    else if (two === "&&" || two === "||") { end(); i++; continue; }
    else if (c === "|") piped = true;
    if (!piped) cur += c;
    if (c === "\\" && quote !== "'" && i + 1 < text.length) { i++; if (!piped) cur += text[i]; }
  }
  end();
  return out;
}

/**
 * The window a shell line is really used in, and the command that says so: the one its commands agree on, whatever sets it up
 * and whatever is only looked at on the way. A check is what a line that has one is for. A script, or commands of several kinds, stay in the terminal.
 */
export function shellUse(line: string): { app: WorkApp; verb?: string } {
  const found = new Map<WorkApp, string>();
  for (const command of commandsIn(line)) {
    let argv: string[];
    try {
      argv = words(command);
    } catch {
      return { app: "terminal" };
    }
    while (/^\w+=/.test(argv[0] ?? "")) argv.shift();
    const name = argv[0]?.split("/").at(-1);
    if (name === undefined || name === "" || SETUP.has(name)) continue;
    const kept = argv.some((w, i) => /^1?>{1,2}(?!&)/.test(w) && !/\/dev\/null$/.test(w) && argv[i + 1] !== "/dev/null");
    const check = RUNNERS.has(name) || argv[0] === "./gradlew" ? argv.slice(1, 6).find((w) => CHECKS.test(w)) : CHECKS.test(name) && name !== "test" ? "" : undefined;
    const say = (app: WorkApp, verb: string) => void (found.has(app) || found.set(app, verb));
    if (check !== undefined) say("ship", `${name} ${check}`.trim());
    else if (name === "git") {
      const sub = argv.slice(1).find((w, i, all) => !w.startsWith("-") && all[i - 1] !== "-C" && all[i - 1] !== "-c") ?? "";
      say(sub === "grep" ? "editor" : "repo", `git ${sub}`.trim());
    } else if (LOOKS.has(name) && !kept && !(name === "sed" && argv.some((w) => /^-i|^--in-place/.test(w))) && !(name === "find" && argv.some((w) => /^-(?:delete|exec)/.test(w)))) say("editor", name);
    else say("terminal", name);
  }
  if (found.has("ship")) return { app: "ship", verb: found.get("ship") as string };
  if (found.size > 1) found.delete("editor");
  const [only] = found;
  return only === undefined || found.size > 1 || only[0] === "terminal" ? { app: "terminal" } : { app: only[0], verb: only[1] };
}

/** The arguments a line of the mcp tool gives, with those that came beside it. */
function lineArgs(line: string, beside: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  try {
    const nested = /\{[\s\S]*\}/.exec(line);
    if (nested) Object.assign(out, JSON.parse(nested[0]));
  } catch { /* cut short, or no JSON after all: the options say what they say */ }
  try {
    const argv = words(line);
    argv.forEach((w, i) => {
      const [, key, value] = /^--([\w-]+)(?:=([\s\S]*))?$/.exec(w) ?? [];
      if (key !== undefined) out[key] = value ?? (argv[i + 1]?.startsWith("--") === false ? argv[i + 1] : true);
    });
  } catch { /* an unclosed quote */ }
  return typeof beside === "object" && beside !== null && !Array.isArray(beside) ? { ...out, ...beside } : out;
}

/** A call as made to the tool itself. tool: its short name, args: what it was given, also when it went through the mcp command line; app: its window, none for what the chat has. */
export type Used = { tool: string; args: Record<string, unknown>; app: WorkApp | undefined; say?: Say; verb?: string };
export function usedIn(name: string, input: Record<string, unknown> = {}): Used {
  let path = placeOf(name);
  let args = input;
  if (path === "ToolSearch") return { tool: path, args, app: "tools" };
  if (path === "mcp") {
    const line = typeof input["line"] === "string" ? input["line"] : "";
    const use = readLine(line, () => []);
    // Looking for a tool and reading its manual are the toolbox's own.
    if (use.op !== "run" || use.at[0] === undefined) return { tool: "mcp", args, app: "tools" };
    path = use.at[0];
    args = lineArgs(line, input["input"]);
    // Executor calls every app through one tool: the app named in the call's path (tools.<app>.<tool>) is what is used.
    const app = path === "executor/call" ? at(args, ["calls", "path"])[0]?.split(".")[1] : undefined;
    if (app !== undefined) path = `executor/${app}`;
  }
  const tail = path.slice(path.indexOf("/") + 1);
  const tool = placeOf(tail) === path ? tail : path.replace("/", "_");
  if (IN_CHAT.test(path)) return { tool, args, app: undefined };
  if (searchOf(tool, args) !== undefined) return { tool, args, app: "editor" };
  if (tool === "Bash" && typeof args["command"] === "string") return { tool, args, ...shellUse(args["command"]) };
  const home = homeOf(path);
  return { tool, args, app: home?.app ?? "tools", ...(home?.say ? { say: home.say } : {}) };
}

/** Each value at a path into v; lists along the way are gone through. */
function at(v: unknown, path: readonly string[]): string[] {
  if (Array.isArray(v)) return v.flatMap((x) => at(x, path));
  const [key, ...rest] = path;
  if (key === undefined) return typeof v === "string" && v !== "" ? [v] : typeof v === "number" ? [String(v)] : [];
  return typeof v === "object" && v !== null ? at((v as Record<string, unknown>)[key], rest) : [];
}
/** A call in the words its window has for it. names: what the ids seen so far stand for. An id nobody named says nothing, so it is left out. */
export function sayCall(say: Say, args: Record<string, unknown>, names: ReadonlyMap<string, string>): { verb: string; target?: string; note?: string } {
  const [verb, of = [], note = []] = say;
  const named = of.flatMap((key) => {
    const found = [...new Set(at(args, key.split(".")))];
    if (key !== "id" && key !== "ids" && key !== "fileId") return found.length === 0 ? [] : [found.join(", ")];
    const known = found.flatMap((id) => names.get(id) ?? []);
    const rest = found.length - known.length;
    return [...(known.length === 0 ? [] : [known.join(", ")]), ...(rest > 0 && found.length > 1 ? [`${known.length === 0 ? "" : "외 "}${rest}개`] : [])];
  });
  const more = note.flatMap((key) => at(args, key.split("."))).join(" · ");
  return { verb: typeof verb === "string" ? verb : verb(args), ...(named.length === 0 ? {} : { target: named.join(" · ") }), ...(more === "" ? {} : { note: more }) };
}

const NAMES = ["subject", "what", "title", "summary"];
/** Remembers what a call's answer calls the things in it by id, and that a thing just made (its answer is an id) is what the call named it. The answer may be cut short, so it is read as far as it goes. */
export function learnNames(names: Map<string, string>, args: Record<string, unknown>, answer: string): void {
  if (!/"id"\s*:/.test(answer)) return;
  const open: Record<string, string>[] = [];
  const keep = (o: Record<string, string>) => {
    const name = NAMES.map((k) => o[k]).find((n) => n !== undefined && n !== "");
    if (o["id"] !== undefined && name !== undefined) names.set(o["id"], name);
  };
  let first: string | undefined;
  for (const m of answer.matchAll(/[{}]|"((?:[^"\\]|\\.)*)"(?:\s*:\s*"((?:[^"\\]|\\.)*)")?/g)) {
    if (m[0] === "{") open.push({});
    else if (m[0] === "}") keep(open.pop() ?? {});
    else if (m[2] !== undefined) {
      let value = m[2];
      try { value = JSON.parse(`"${m[2]}"`) as string; } catch { /* as it stands */ }
      const o = open.at(-1);
      if (o) o[m[1] as string] ??= value;
      if (m[1] === "id" && open.length === 1) first ??= value;
    }
  }
  open.forEach(keep);
  const given = [...NAMES, "text"].map((k) => args[k]).find((v): v is string => typeof v === "string" && v !== "");
  if (first !== undefined && given !== undefined && !names.has(first)) names.set(first, given);
}
