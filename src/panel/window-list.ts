/**
 * The windows a conversation's canvas can have. Those rhobot's tools are used in are each declared once here: which tools belong to
 * it, how it looks and what its calls are called. A new window is one more entry; its place on the canvas, its color, its icon and its
 * way into the window list follow from it. Pure data: the app bundles this file too, and the tools (threads/tools.ts) and the
 * slips need only this of the canvas. What a call is taken for is windows.ts, where things stand desk.ts.
 */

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

/** The panel's own screens as windows (app/apps.tsx draws them), by the name a channel declares for its own. The user opens them on any conversation's canvas; no tool use brings them. */
export const PAGE_IDS = ["bookmarks", "todo", "notes", "scrum", "news", "storybook", "followers", "projects"] as const;
export type Page = (typeof PAGE_IDS)[number];
export const isPage = (win: string | undefined): win is Page => (PAGE_IDS as readonly (string | undefined)[]).includes(win);
/** An app rhobot made in the conversation (a surface of show_ui with a window), by its surfaceId. */
export type AppWin = `ui:${string}`;
export const isApp = (win: unknown): win is AppWin => typeof win === "string" && /^ui:./.test(win);
/** What stands beside the chat for the user to work in, no matter what tools run: a screen of the panel, or an app. */
export type Sheet = Page | AppWin;
export const isSheet = (win: string | undefined): win is Sheet => isPage(win) || isApp(win);
/** A window on the canvas: one per kind of tool, the sheets, and the conversation's. */
export type Win = WorkApp | Sheet | "chat";

/** The windows rhobot can place besides its apps. */
export const WIN_IDS = ["chat", ...PAGE_IDS, ...WORK_APPS] as const;
export const COLUMN_WIDTHS = ["narrow", "normal", "wide"] as const;
/** Windows one above the other. */
export type Column = { windows: Win[]; width?: (typeof COLUMN_WIDTHS)[number] };
/** How rhobot laid a conversation's windows out (arrange_windows), left to right. id: this time it did. */
export type Layout = { id: string; columns: Column[] };

/** What is wrong with these columns; undefined: nothing. */
export function columnsFault(columns: readonly Column[]): string | undefined {
  const all = columns.flatMap((c) => c.windows);
  if (new Set(all).size < all.length) return "a window stands in two places";
  if (columns.some((c) => c.windows.includes("chat") && c.windows.length > 1)) return "the chat has a column of its own";
  return undefined;
}
