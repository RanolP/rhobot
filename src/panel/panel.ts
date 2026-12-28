import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { gzipSync } from "node:zlib";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Feedforward } from "./feedforward.ts";
import type { QuickReplies } from "./quick-replies.ts";
import { readable, ReadMarks, unreadOf } from "./read-marks.ts";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { keepNothing, type Keep } from "../durable/kept.ts";
import type { Event } from "../orchestrator/event.ts";
import { storybook, type ToolEntry } from "./storybook.ts";
import type { NoteTree } from "./note-tree.ts";
import { CC_ID, ccHeader, ccLog, ccRows } from "./claude-cloud.ts";
import type { RemoteSession } from "../relay/remote.ts";
import { AMP_ID, ampHeader, ampLog, ampMeta, ampModelId, ampSend, ampThread, ampThreads, ampTitle } from "./amp.ts";
import type { ScheduleRow } from "./schedules.ts";
import type { WhatsNewIssue } from "./whats-new.ts";
import type { NewsCard } from "../news/cards.ts";
import type { ScrumStore } from "../scrum/store.ts";
import type { FollowerDay } from "./followers.ts";
import type { Project } from "../memory/projects.ts";
import type { NoteRef } from "./notes.ts";
import { deployCard, foldDeploys, type Layer } from "./deploy.ts";
import type { CalendarEvent, Todo } from "../todo/todos.ts";
import { formatWhen, parseWhen } from "../todo/when.ts";
import type { CallGroup, EventCard, Field, FileRow, HeadPart, Item, Log, Part, Step, SysDetail, Tone } from "./log-types.ts";
import { COOKIE, hasPanelCookie, pagesBuild, refuse, servePages } from "./pages.ts";
import { browserHub, type BrowserInput } from "../browser/hub.ts";
import { DEV_PATH, forwardDev } from "../code/dev-proxy.ts";
import type { LoginState } from "../jira/login.ts";
import type { McpLoginState } from "../mcp/login.ts";
import type { Parked } from "../orchestrator/sinks.ts";
import type { SourceStatus } from "../sources/status.ts";
import type { DeployQueueItem, DeployRecord, DeployState } from "../supervisor/state.ts";
import type { Dispatch } from "../threads/dispatches.ts";
import { foldSurfaces, type Surface, type UiEntry, validateA2ui } from "../threads/a2ui.ts";
import { isGuestOrigin } from "../threads/origins.ts";
import type { GitStatus } from "./git.ts";
import { firstSentence } from "../sandbox/mcpcli.ts";
import { placeOf, toolDirs, type ToolFile } from "./tool-fs.ts";
import type { Layout } from "./window-list.ts";
import { NEW_CHAT, ownImage, SHELF, type Slip, slipOf } from "./slips.ts";
import { maskSecrets, slip, workEntries, type WorkLog, type WorkSource } from "./work.ts";
import { xMedia } from "../relay/x-media.ts";

type McpRow = { name: string; state: "running" | "idle" | "failed"; lastError?: string; auth?: "not-logged-in" | "ok" | "refresh-failing" };
const MAX_BODY = 64 * 1024;
/** A chat send may carry pasted preview-sized images (base64), so it alone gets a larger body; other files go through /api/chat/upload. */
const MAX_UPLOAD = 16 * 1024 * 1024;
/**
 * How a pasted image rides in a web chat message's text: the agent reads the file at that path; the chat shows the image.
 * A typed mark is stripped, so this and FILE_MARK match only what the panel writes (an absolute path), not words like [이미지: a.png].
 */
export const IMAGE_MARK = /\n?\[이미지: (\/[^\]\n]*?\.(?:png|jpe?g|gif|webp))\]/g;
const IMAGE_EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
/** Saves one pasted image (a data: URL) under dir; undefined when it is not a supported image. */
export function saveUpload(dir: string, dataUrl: string): string | undefined {
  const m = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!m) return undefined;
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}.${IMAGE_EXT[m[1]!]}`);
  writeFileSync(path, Buffer.from(m[2]!, "base64"));
  return path;
}

/** How an attached file rides in a web chat message's text: the agent opens the path (a zip also names the folder it was unpacked to). */
export const FILE_MARK = /\n?\[파일: \/[^\]\n]+ \(\d+ bytes\)[^\]\n]*\]/g;
/**
 * Saves one attached file of any kind (a data: URL) as dir/<unique>/<its own name>, so the agent sees the real name.
 * A zip is also unpacked beside it, and a .mid gets its notes as text, so both can be read without another tool.
 * Returns the line for the message.
 */
export async function saveBlob(dir: string, name: string, source: AsyncIterable<Uint8Array>): Promise<string> {
  const safe = (name.split(/[\\/]/).pop() ?? "").replace(/[\x00-\x1f\]]/g, "").trim().slice(0, 120) || "file";
  const folder = join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}`);
  mkdirSync(folder, { recursive: true });
  const path = join(folder, safe);
  // Streamed to disk, so a file of any size reaches the agent as a path and never rides in a message or in memory.
  await pipeline(source, createWriteStream(path));
  const size = statSync(path).size;
  if (/\.midi?$/i.test(safe)) {
    try {
      const { midiText } = await import("./midi-text.ts");
      writeFileSync(`${path}.txt`, midiText(readFileSync(path)));
      return `[파일: ${path} (${size} bytes), 음 목록 ${path}.txt]`;
    } catch (error) {
      return `[파일: ${path} (${size} bytes), 음 풀기 실패: ${error instanceof Error ? error.message : String(error)}]`;
    }
  }
  if (!/\.zip$/i.test(safe)) return `[파일: ${path} (${size} bytes)]`;
  const bytes = readFileSync(path);
  try {
    const { readZip } = await import("../mcp/drive-unzip.ts");
    const out = join(folder, safe.replace(/\.zip$/i, ""));
    let n = 0;
    for (const e of readZip(bytes)) {
      const rel = e.path.split("/").filter((p) => p !== "" && p !== "." && p !== "..").join("/");
      if (rel === "") continue;
      mkdirSync(dirname(join(out, rel)), { recursive: true });
      writeFileSync(join(out, rel), e.data);
      n++;
    }
    return `[파일: ${path} (${bytes.length} bytes), 풀린 폴더 ${out} (${n}개)]`;
  } catch (error) {
    return `[파일: ${path} (${bytes.length} bytes), 압축 풀기 실패: ${error instanceof Error ? error.message : String(error)}]`;
  }
}

/** Everything the panel reads or does; main.ts fills it from the live modules, so the panel holds no state of its own. */
export type PanelDeps = {
  inbox: () => Parked[];
  /** parent: the thread whose work led to this one (the panel nests it there); causeType: the type of the event that opened it. */
  threads: () => { id: string; origin: { interface: string; address?: unknown }; agent?: string; auto?: boolean; createdAt?: string; parent?: string; causeType?: string; channel?: boolean; widget?: string; lastActivity?: string; usageRatio?: number; rollovers?: { count: number; last?: { at: string; reason: string } } }[];
  /** The user's main conversations (one per chat platform: Telegram main chat, Discord DM), pinned atop the sidebar; empty: none open yet. */
  mainThread?: () => string[];
  /** Agent definitions, shown only: the router alone picks a thread's agent. */
  agents?: () => { id: string; model: string; description: string; builtin: boolean; tools?: readonly string[] }[];
  /** The agent a thread gets when the router has nothing better. */
  defaultAgent?: () => string;
  /** The plan's rate-limit windows as last read (percent 0-100), for the composer's footer; absent or empty: unknown. */
  limits?: () => { type: string; percent: number; resetsAt?: string; status?: string; at?: string }[];
  /** The full model id a configured name runs as ("opus" → "claude-opus-5-5"), for the composer's footer. */
  modelId?: (name: string) => string;
  schedules: () => ScheduleRow[];
  /** layers: on a self-deploy approval, its stack up to and including it, bottom first. */
  requests: () => { id: string; threadId?: string; kind: "input" | "decision"; question: string; options?: string[]; layers?: Layer[] }[];
  /** The user's own to-dos (memory notes under todo/, one per item), listed under 할 일 beside what threads ask. */
  userTodos?: () => Todo[];
  /** The next week of the user's calendar as last read, shown among the to-dos by time. */
  calendar?: () => CalendarEvent[];
  /** Writes a to-do (when: its time, src/todo/when.ts); returns its path. */
  todoAdd?: (title: string, when: string | undefined) => string;
  /** Gives a to-do another time, or none; false when no such to-do. */
  todoWhen?: (path: string, when: string | undefined) => boolean;
  /** Marks one of the user's to-dos done (the note leaves memory; history keeps it); false when no such to-do. */
  todoDone?: (path: string) => boolean;
  /** Answers an open request: an input's text, or a decision's option text; false when no open request takes that answer (answered 409). */
  answer: (id: string, text: string) => boolean;
  /** Closes an open request without answering it, and drops what hangs on it (a pending deploy); false when it is not open (answered 409). */
  close: (id: string) => boolean;
  journal: (n: number) => unknown[];
  mcp: () => McpRow[] | Promise<McpRow[]>;
  sources: () => SourceStatus[];
  jira: () => Promise<{ state: "not-logged-in" | "ok" | "refresh-failing"; error?: string; account?: { name?: string; email?: string; site?: string } }>;
  /** The Jira login run in the host; start and choose throw when they do not apply (answered 409). */
  jiraLogin: { state: () => LoginState; start: (force: boolean) => void; choose: (siteId: string) => void };
  /** The Gemini App backend's Google OAuth login (src/threads/gemini-app-auth.ts): login returns the sign-in URL, complete takes a pasted redirect. */
  geminiApp?: { loginState: () => { state: string; at?: string; account?: string; url?: string; error?: string }; login: (options: { acceptTerms?: boolean }) => Promise<{ url: string }>; complete: (redirectUrl: string) => Promise<void> };
  /** The browser login of an OAuth MCP server run in the host; start throws when it does not apply (answered 409). */
  mcpLogin: { state: () => McpLoginState; start: (server: string) => void };
  /** A thread's journaled events, oldest first, open or ended; undefined when no thread has that id. */
  conversation: (threadId: string) => { open: boolean; agent?: string; auto?: boolean; session?: { sessionId?: string; agent?: { id: string; model: string } }; log: { direction: "in" | "out"; event: Event }[]; ui: { afterEventId?: string; message: unknown }[] } | undefined;
  /** A user action on an A2UI surface, sent to the thread as a ui.action event; false when no open thread has that id (answered 409). */
  uiAction: (threadId: string, action: { surfaceId: string; action: unknown; dataModel: unknown }) => boolean;
  /** Keeps what the user set in a surface (an updateDataModel message) without starting a turn; false when no open thread has that id (answered 409). */
  uiEdit?: (threadId: string, message: unknown) => boolean;
  /** Threads that ended, most recent first. */
  endedThreads: () => { id: string; origin: { interface: string }; agent?: string; parent?: string; causeType?: string; channel?: boolean; endedAt: string }[];
  /** Ends an open thread on the user's say (now, or after its running turn); undefined when no open thread has that id (answered 409). */
  closeThread: (threadId: string) => "archived" | "after-turn" | undefined;
  /** Tool calls of the thread's agent sessions, keyed by the event whose turn made them. since (ms): only what the turns from then on need; older ones may be missing. */
  toolCalls: (threadId: string, since?: number) => Promise<Map<string, ToolCall[]>>;
  /** Dispatches (파견, delegate_task forks), shown as child threads of the thread that sent them; absent: none. */
  dispatches?: () => readonly Dispatch[];
  /** A finished dispatch's own tool calls (from its fork session). */
  dispatchCalls?: (id: string) => Promise<ToolCall[]>;
  /** Coding tasks (code_task and the like), whose tool calls show in the thread that owns them; absent: none. stamp moves when the task's calls do. */
  codeTasks?: () => readonly { id: string; threadId: string; title: string; startedAt: string; running: boolean; progress?: { at: string; text: string } }[];
  codeTaskStamp?: (id: string) => string | undefined;
  codeTaskCalls?: (id: string) => Promise<ToolCall[]>;
  /** The port of the dev server (code_serve) a page path's key names; absent: none. */
  devPort?: (key: string) => number | undefined;
  /** True while the thread is writing a message to the chat page; its progress draft's text when it shows one. */
  composing: (threadId: string) => boolean | string;
  /** Threads with an event queued or a turn running. */
  busy: () => Set<string>;
  /** Sends text typed on the chat page to an open thread, or to a new chat thread (also when the named one ended); returns the thread id. */
  /** agent: reopen an ended thread on this agent (another one continues from a compacted handoff); ignored otherwise. */
  /** newThread goes to the web main conversation while one is open (opening it otherwise); fresh (debug mode) always opens a thread of its own. */
  chatSend: (to: { threadId: string } | { newThread: true; fresh?: boolean }, text: string, agent?: string, todo?: string) => string | Promise<string>;
  /** owner/repo names offered when @-mentioning a repo on the chat page; absent means no candidates. */
  githubRepos?: () => Promise<string[]>;
  /** The supervisor's deploy state; absent when rhobot runs without one. */
  deploy?: () => DeployState;
  /** What waits to deploy now, and the recent deploys newest first, with the thread a routed result landed in. */
  deployHistory?: () => { queue: DeployQueueItem[]; history: (DeployRecord & { routedTo?: string })[] };
  /** Deploys or discards a layer waiting for approval, from the Status page, also when its request was lost (closed thread, restart); false when it is not pending (answered 409). */
  deployDecide?: (id: string, approve: boolean) => boolean;
  /** The Status page's git graph (src/panel/git.ts): local main against origin main after a fetch, a commit's diff, and a manual push; absent: no graph. marks: other commits it must reach. */
  git?: {
    status: (marks: string[]) => Promise<GitStatus>;
    show: (sha: string) => Promise<{ ok: boolean; text: string; truncated: boolean }>;
    push: (request: { force?: boolean; lease?: string; main?: string }) => Promise<{ ok: boolean; output: string }>;
  };
  /** A short human title for a thread (its first message); undefined when none yet, and the sidebar shows the id. */
  threadTitle?: (threadId: string) => string | undefined;
  threadTopic?: (threadId: string) => string | undefined;
  /** The tool catalog the Storybook page lists; absent: none. */
  tools?: () => ToolEntry[];
  /** The work pane's toolbox: rhobot's own tools (cli: the mcp command line has them too), and the MCP servers with the tools they were last seen to have. Opens no server. */
  toolbox?: () => { own: { name: string; description: string; cli: boolean }[]; servers: string[]; remote: { name: string; description?: string }[] };
  /** The Claude Code cloud sessions remote_task started (src/relay/remote.ts) and the transcript lines their hooks pushed; absent: no Claude section. */
  remote?: { sessions: () => RemoteSession[]; transcript: (id: string) => unknown[]; send: (id: string, text: string) => Promise<unknown> };
  /** Weekly "What's New" issues (memory rhobot/whats-new/*.md), raw file text, newest first; absent: none. */
  whatsNew?: () => WhatsNewIssue[];
  /** The daily follower counts the 팔로워 page draws, oldest first. */
  followers?: () => FollowerDay[];
  /** The user's projects, which outlive the threads that work on them. */
  projects?: () => Project[];
  /** The daily scrum board (src/scrum/store.ts) the 스크럼 page draws and edits; absent: no such page. */
  scrum?: Pick<ScrumStore, "build" | "panes" | "command" | "stamp" | "hasToday" | "carryover">;
  /** Collects my open issues and PRs onto today's board (src/scrum/sync.ts); the log lines come back. */
  scrumSync?: () => Promise<string[]>;
  /** The scrum as actually submitted to LAS for a date (header line dropped); undefined when none was written or LAS is unreachable. */
  scrumSubmitted?: (date: string) => Promise<string | undefined>;
  /** How rhobot laid a conversation's windows out (arrange_windows); undefined: it has not. */
  layout?: (threadId: string) => Layout | undefined;
  /** The X bookmarks not yet triaged (src/relay/x-bookmarks-import.ts inboxBookmarks), one page; absent: no such page. */
  bookmarks?: (page: { offset: number; query: string; sort: string }) => unknown;
  /** What moves when that page would look different. */
  bookmarkStamp?: () => unknown;
  /** The mail inbox, one page (src/sources/fastmail.ts inbox), beside the bookmarks in the Inbox widget; undefined: no mail source. */
  mail?: () => Promise<unknown[] | undefined>;
  /** The shared memory's wiki and notes as the 노트 page's document tree; absent: no such page. */
  notes?: NoteTree;
};

/** A thread's title from its journaled log: the first incoming message's text cut to one line, else the first event's type. */
const decodeEntities = (s: string): string =>
  s.replace(/&(lt|gt|quot|#39|apos|amp);/g, (_, n: string) => ({ lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'", amp: "&" })[n] as string);

/** The fixed topic a thread split off as a channel was opened with (its thread.split title); the title above stays the conversation's own, shown under it. */
export function topicOf(log: { direction: "in" | "out"; event: Event; importedFrom?: string }[]): string | undefined {
  const split = log.find((e) => e.direction === "in" && e.importedFrom === undefined && e.event.type === "thread.split")?.event.payload as { title?: unknown } | undefined;
  return typeof split?.title === "string" && split.title.trim() !== "" ? split.title.trim() : undefined;
}

export function titleOf(log: { direction: "in" | "out"; event: Event; importedFrom?: string }[]): string | undefined {
  const incoming = log.filter((e) => e.direction === "in" && e.importedFrom === undefined);
  for (const { event } of incoming) {
    const text = (event.payload as { text?: unknown } | undefined)?.text;
    // A mention of someone else stays in the text as <@id>, which names nobody in a title.
    const line = typeof text === "string" ? text.replace(/<@!?\w+>/g, "").trim().replace(/\s+/g, " ") : "";
    if (line !== "") {
      return line.length > 40 ? `${line.slice(0, 40)}…` : line;
    }
  }
  // An event-opened thread (rss.item, agenda.due...) is named by its payload's own title, not by its type, which the sidebar shows anyway.
  for (const { event } of incoming.slice(0, 1)) {
    const payload = event.payload as Record<string, unknown> | undefined;
    const key = TITLE_KEYS.find((k) => typeof payload?.[k] === "string" && (payload[k] as string).trim() !== "");
    if (key) {
      // Feed titles arrive HTML-escaped (&lt;pre&gt;); decode them once so esc() does not show the entities.
      const line = decodeEntities((payload?.[key] as string).trim().replace(/\s+/g, " "));
      return line.length > 40 ? `${line.slice(0, 40)}…` : line;
    }
  }
  return incoming[0]?.event.type;
}

/** loginCode: a one-time code for /?login=<code> (LOGIN_CODE_TTL_MS), so a link sent to a chat does not carry the lasting token. */
export type Panel = { url: string; port: number; token: string; loginCode: () => string; close: () => Promise<void> };
export const LOGIN_CODE_TTL_MS = 10 * 60_000;

const withTitle = <T extends { id: string }>(deps: PanelDeps, t: T): T & { title?: string; topic?: string } => {
  const title = deps.threadTitle?.(t.id);
  const topic = deps.threadTopic?.(t.id);
  return { ...t, ...(title === undefined ? {} : { title }), ...(topic === undefined ? {} : { topic }) };
};

/** Whether a Slack guest thread is a conversation to list: someone spoke to the bot. The bot's own lounge turns (chatter it joined, its visit) are not, even when it spoke. */
export const guestTalk = (log: readonly { direction: "in" | "out"; event: Event }[]): boolean =>
  log.some((e) => {
    const p = e.event.payload as { chatter?: unknown; loungeNews?: unknown } | null;
    return e.direction === "in" && e.event.type === "slack.mention" && p?.chatter !== true && p?.loungeNews !== true;
  });

/** Everything the panel shows as one read-only object (/api/state). */
export async function snapshot(deps: PanelDeps) {
  return {
    inbox: deps.inbox().map((p) => ({ receivedAt: p.receivedAt, event: p.event })),
    threads: deps.threads().map((t) => withTitle(deps, t)),
    ended: deps.endedThreads().map((t) => withTitle(deps, t)),
    agents: deps.agents?.() ?? [],
    defaultAgent: deps.defaultAgent?.(),
    deploy: deps.deploy?.(),
    deployHistory: deps.deployHistory?.() ?? { queue: [], history: [] },
    git: deps.git !== undefined,
    schedules: deps.schedules(),
    requests: deps.requests(),
    journal: deps.journal(100),
    connections: await connections(deps),
  };
}

/** Only Settings shows these; mcp and jira run in parallel since each can wait on the keychain or the network. */
async function connections(deps: PanelDeps) {
  const [mcp, jira] = await Promise.all([deps.mcp(), deps.jira()]);
  return { mcp, mcpLogin: deps.mcpLogin.state(), sources: deps.sources(), jira: { ...jira, login: deps.jiraLogin.state() }, geminiApp: deps.geminiApp?.loginState() };
}

/** What the Status page draws from. */
export function statusPage(deps: PanelDeps) {
  return {
    deploy: deps.deploy?.(),
    queue: deps.deployHistory?.().queue ?? [],
    git: deps.git !== undefined,
    schedules: deps.schedules().map((x) => ({ ...x, title: deps.threadTitle?.(x.threadId) })),
  };
}
/** How many sources the work pane lists when fewer are running. */
const WORK_SOURCES = 6;
/** How many of a thread's latest entries its view shows until more are asked for (thread.tsx PAGE). */
const VIEW_TAIL = 150;
/** A thread's calls as a number that moves when one is made and again when it comes back. */
const countCalls = (tools: ReadonlyMap<string, ToolCall[]>): number => {
  let n = 0;
  for (const list of tools.values()) for (const c of list) n += c.result === undefined ? 1 : 2;
  return n;
};
/** How many pages one stream follows: more than there are windows to show them in. */
const PAGES_MAX = 12;
/** How long a slip that was thrown away is still kept (ms). */
const SLIP_UNDO = 24 * 60 * 60_000;
/** The pages /api/stream?page= follows (given once for each): the info pages, and an outside agent's conversation. */
const PAGE_NAME = /^(?:status|bookmarks|settings|journal|news|followers|projects|slips|notes\/.{0,300}|amp|amp\/T-[A-Za-z0-9-]{1,80}|cc|cc\/rt_[0-9a-f]{12})$/;
export type StatusPage = ReturnType<typeof statusPage>;
export type SettingsPage = Awaited<ReturnType<typeof connections>>;

type AgentRow = NonNullable<ReturnType<NonNullable<PanelDeps["agents"]>>>[number];

/**
 * The composer footer's data: the model the thread's next turn runs on (the running session's when it has one, else its
 * agent's; a new chat: the default agent's) and the plan's rate-limit windows.
 */
export function composerInfo(deps: Pick<PanelDeps, "agents" | "defaultAgent" | "limits" | "modelId">, thread?: { open?: boolean; agent?: string; session?: { sessionId?: string; agent?: { id: string; model: string } } }): { agent?: string; model?: string; limits: NonNullable<ReturnType<NonNullable<PanelDeps["limits"]>>>; agents?: { id: string; model: string }[] } {
  const agentId = thread === undefined ? deps.defaultAgent?.() : thread.agent;
  const list = deps.agents?.() ?? [];
  const def = list.find((a) => a.id === agentId);
  const started = thread?.session?.sessionId !== undefined ? thread.session.agent : undefined;
  const configured = started?.model ?? def?.model;
  const model = configured === undefined ? undefined : (deps.modelId?.(configured) ?? configured);
  // An ended thread may reopen on another agent: the same one resumes its session, another continues from a compacted handoff.
  const agents = thread?.open === false && list.length > 1 ? list.map((a) => ({ id: a.id, model: deps.modelId?.(a.model) ?? a.model })) : undefined;
  return { ...(agentId === undefined ? {} : { agent: agentId }), ...(model === undefined ? {} : { model }), limits: deps.limits?.() ?? [], ...(agents === undefined ? {} : { agents }) };
}

/**
 * A thread page's agent line, read-only: the thread's agent and model, whether the router picked it, and the session's own
 * settings when they differ (the change waits for a handoff at the next turn).
 */
export function agentHeader(thread: { open: boolean; agent?: string; auto?: boolean; session?: { sessionId?: string; agent?: { id: string; model: string } } }, agents: readonly AgentRow[]): HeadPart[] {
  if (thread.agent === undefined) return [];
  const def = agents.find((a) => a.id === thread.agent);
  const started = thread.session?.sessionId !== undefined ? thread.session.agent : undefined;
  const pending = started && (started.id !== thread.agent || (def !== undefined && started.model !== def.model));
  return [
    { t: thread.agent, strong: true, ...(def?.description ? { title: def.description } : {}) },
    ...(def && def.model !== thread.agent ? [{ t: def.model }] : []),
    ...(def?.tools ? [{ t: `tools ${def.tools.join(", ")}` }] : []),
    ...(pending ? [{ t: `지금 세션은 ${started.id} (${started.model}), 다음 턴에 handoff 후 전환` }] : []),
  ];
}

/** A project as the 프로젝트 page draws it. busy, asks: one of its threads works now, or waits on the user; links: the notes its text names. */
export type ProjectRow = Project & { busy: boolean; asks: boolean; links: Record<string, NoteRef> };

/** How long a finished dispatch stays in the thread list after it ends. */
export const DISPATCH_LINGER_MS = 30 * 60_000;

/** How long a temporary topic (a split-off thread that is not a standing channel, or a Slack mention's thread) stays under its chat in the sidebar after it last moved. */
export const TOPIC_LINGER_MS = 72 * 3_600_000;
/** The same for one that has ended: it shows dimmed this long after its end (a split with a message still unread: TOPIC_LINGER_MS, so its result is not lost). */
export const ENDED_TOPIC_LINGER_MS = 3_600_000;
/** A thread split off for one job, not a standing channel: it ends when the job is done. */
const isTopic = (t: { causeType?: string; channel?: boolean }): boolean => t.causeType === "thread.split" && t.channel !== true;

/**
 * kind dispatch: a 파견 (delegate_task fork), not a thread of its own; it stays under its parent while the parent shows.
 * temp: a temporary topic to list under its chat now. Hiding is only this flag going away: the thread stays as it is, and moving again brings it back.
 * A Slack mention's thread (guest) is one too. Both end once their work is done and keep the flag for a while after that.
 */
type TreeNode = { id: string; title?: string; topic?: string; open: boolean; origin: { interface: string }; agent?: string; auto?: boolean; parent?: string; causeType?: string; channel?: true; temp?: true; widget?: string; kind?: "dispatch"; at: string };
type TreeRow = { node: TreeNode; depth: number };

/**
 * Threads as a caller tree: each thread under the thread whose work opened it. live holds every open thread, with an ended
 * ancestor kept (dimmed) when it has open descendants; ended holds the rest. Roots run most recent first (last activity); children run oldest first, like calls.
 */
export function threadForest(open: readonly { id: string; title?: string; topic?: string; origin: { interface: string }; agent?: string; auto?: boolean; parent?: string; causeType?: string; channel?: boolean; widget?: string; createdAt?: string; lastActivity?: string; guest?: boolean }[], ended: readonly { id: string; title?: string; origin: { interface: string }; agent?: string; parent?: string; causeType?: string; channel?: boolean; endedAt: string; guest?: boolean; unread?: boolean }[], _waiting: ReadonlyMap<string, number> = new Map(), dispatches: readonly Dispatch[] = [], now = Date.now()): { live: TreeRow[]; ended: TreeRow[] } {
  // A finished dispatch is history: it shows under its parent only for a while after it ends, then leaves the list (its page stays reachable from the parent's report).
  dispatches = dispatches.filter((d) => d.finishedAt === undefined || now - Date.parse(d.finishedAt) < DISPATCH_LINGER_MS);
  const nodes = new Map<string, TreeNode>();
  for (const t of ended) nodes.set(t.id, { id: t.id, ...(t.title === undefined ? {} : { title: t.title }), open: false, origin: t.origin, ...(t.agent === undefined ? {} : { agent: t.agent }), ...(t.parent === undefined ? {} : { parent: t.parent }), at: t.endedAt });
  for (const t of open) nodes.set(t.id, { id: t.id, ...(t.title === undefined ? {} : { title: t.title }), ...(t.topic === undefined ? {} : { topic: t.topic }), open: true, origin: t.origin, ...(t.agent === undefined ? {} : { agent: t.agent }), ...(t.auto ? { auto: true } : {}), ...(t.parent === undefined ? {} : { parent: t.parent }), ...(t.causeType === undefined ? {} : { causeType: t.causeType }), ...(t.channel === true ? { channel: true } : {}), ...(t.widget === undefined ? {} : { widget: t.widget }), at: t.lastActivity ?? t.createdAt ?? "" });
  for (const n of nodes.values()) if (n.open && isTopic(n) && n.widget === undefined && now - Date.parse(n.at) < TOPIC_LINGER_MS) n.temp = true;
  for (const t of ended) {
    const n = nodes.get(t.id);
    if (n?.open === false && isTopic(t) && now - Date.parse(t.endedAt) < (t.unread === true ? TOPIC_LINGER_MS : ENDED_TOPIC_LINGER_MS)) n.temp = true;
  }
  for (const t of [...ended, ...open]) {
    const n = nodes.get(t.id);
    if (t.guest === true && n !== undefined && now - Date.parse(n.at) < (n.open ? TOPIC_LINGER_MS : ENDED_TOPIC_LINGER_MS)) n.temp = true;
  }
  // A dispatch hangs under the thread that sent it; one whose thread is gone from the list is not shown at all.
  for (const d of dispatches) if (nodes.has(d.threadId) && !nodes.has(d.id)) nodes.set(d.id, { id: d.id, title: d.title, open: d.finishedAt === undefined, origin: { interface: "dispatch" }, parent: d.threadId, causeType: "파견", kind: "dispatch", at: d.startedAt });
  const children = new Map<string, TreeNode[]>();
  const roots: TreeNode[] = [];
  for (const n of nodes.values()) {
    // A parent outside the known set, or a cycle back to self, makes the node a root.
    if (n.parent !== undefined && n.parent !== n.id && nodes.has(n.parent)) (children.get(n.parent) ?? children.set(n.parent, []).get(n.parent) as TreeNode[]).push(n);
    else roots.push(n);
  }
  const subtree = (n: TreeNode, seen = new Set<string>()): TreeNode[] => {
    if (seen.has(n.id)) return [];
    seen.add(n.id);
    return [n, ...(children.get(n.id) ?? []).flatMap((c) => subtree(c, seen))];
  };
  const hasOpen = (n: TreeNode) => subtree(n).some((x) => x.open);
  const latest = (n: TreeNode) => subtree(n).reduce((m, x) => (x.at > m ? x.at : m), "");
  const walk = (n: TreeNode, depth: number, keep: (n: TreeNode) => boolean, out: TreeRow[], seen: Set<string>) => {
    if (seen.has(n.id) || !keep(n)) return;
    seen.add(n.id);
    out.push({ node: n, depth });
    for (const c of [...(children.get(n.id) ?? [])].sort((a, b) => a.at.localeCompare(b.at))) walk(c, depth + 1, keep, out, seen);
  };
  const order = (a: TreeNode, b: TreeNode) => latest(b).localeCompare(latest(a));
  const live: TreeRow[] = [];
  const liveSeen = new Set<string>();
  // A finished dispatch stays under its live parent, like a child thread's finished turn, instead of moving to the ended list.
  for (const r of roots.filter(hasOpen).sort(order)) walk(r, 0, (n) => hasOpen(n) || n.kind === "dispatch", live, liveSeen);
  const rest: TreeRow[] = [];
  const restSeen = new Set(liveSeen);
  // An ended thread already shown above as an ancestor is not repeated; its ended children root here under their own id.
  const endedRoots = [...nodes.values()].filter((n) => !restSeen.has(n.id) && !n.open && (n.parent === undefined || !nodes.has(n.parent) || restSeen.has(n.parent)));
  for (const r of endedRoots.sort((a, b) => latest(b).localeCompare(latest(a)))) walk(r, 0, (n) => !n.open, rest, restSeen);
  return { live, ended: rest };
}

/** The scrum session is the thread that holds the running daily scrum schedule, so the page chats with whichever thread owns it. */
export function scrumThread(schedules: readonly ScheduleRow[]): string | null {
  return schedules.find((s) => s.skill === "scrum" && s.paused !== true)?.threadId ?? null;
}

const textOf = (payload: unknown): string | undefined =>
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
const jobReport = (log: readonly { direction: "in" | "out"; event: Event }[], id: string): string | undefined =>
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

const TITLE_KEYS = ["title", "summary", "what", "name", "message", "reason"];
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
const USER_TYPES = new Set(["webchat.message", "telegram.message", "user.input", "user.decision", "ui.action"]);
/** Tools that only carry the conversation itself (the message is already in the log): not listed among a turn's tool calls. */
const HIDDEN_TOOLS = new Set(["start_message", "send_message", "react", "handoff"]);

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
const videoMime = (path: string | undefined): string | undefined => VIDEO_MIME[(path?.split(".").pop() ?? "").toLowerCase()];

/**
 * The most one answer to an open-ended range ("from here on") carries. A player asks for the next stretch by itself.
 * Without this, one that has buffered enough stops reading but holds its connection, with the rest of the file waiting
 * in it: Firefox does so, and a browser has six connections to a plain HTTP host.
 */
export const STRETCH = 2 * 1024 * 1024;
/** Streams a file, or a stretch of it from where it is asked for: a player starts at once and jumps ahead without the rest. */
async function sendStretch(req: IncomingMessage, res: ServerResponse, path: string, mime: string): Promise<void> {
  const { size } = statSync(path);
  const base = { "Content-Type": mime, "X-Content-Type-Options": "nosniff", "Accept-Ranges": "bytes", "Cache-Control": "private, no-cache" };
  const [, a = "", b = ""] = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "") ?? [];
  const asked = a !== "" || b !== "";
  const start = a !== "" ? Number(a) : b !== "" ? Math.max(0, size - Number(b)) : 0;
  const end = a === "" ? size - 1 : Math.min(b === "" ? start + STRETCH - 1 : Number(b), size - 1);
  if (asked && start > end) return void res.writeHead(416, { ...base, "Content-Range": `bytes */${size}` }).end();
  res.writeHead(asked ? 206 : 200, { ...base, "Content-Length": end - start + 1, ...(asked ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {}) });
  if (size === 0) return void res.end();
  await pipeline(createReadStream(path, { start, end }), res).catch((e: NodeJS.ErrnoException) => {
    // A player drops the connection whenever it jumps or has buffered enough.
    if (e.code !== "ERR_STREAM_PREMATURE_CLOSE" && e.code !== "ECONNRESET" && e.code !== "EPIPE") throw e;
  });
}

const linkTitles = new Map<string, Promise<LinkPreview | undefined>>();
const PRIVATE_HOST = /^(localhost|.*\.localhost|.*\.local|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.|\[)/i;
const unescapeHtml = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)));

/**
 * The page title of a public http(s) link (og:title, else <title>), for showing a chat link by its title instead of the
 * raw URL. Private and loopback hosts are never fetched; a failure or an untitled page gives undefined. Cached per URL.
 */
export function linkTitle(raw: string, store?: LinkPreviewStore): Promise<LinkPreview | undefined> {
  let url: URL;
  try { url = new URL(raw); } catch { return Promise.resolve(undefined); }
  if (!/^https?:$/.test(url.protocol) || PRIVATE_HOST.test(url.hostname)) return Promise.resolve(undefined);
  const hit = linkTitles.get(url.href);
  if (hit) return hit;
  const kept = store?.get(url.href);
  if (kept) return Promise.resolve(kept);
  const job: Promise<LinkPreview | undefined> = (isTweet(url) ? tweetPreview(url, store?.translate) : pageTitle(url).then((title) => (title === undefined ? undefined : { title })))
    .then((p: LinkPreview | undefined) => {
      // Only a translated (or already Korean) tweet is kept on disk, so one whose translation failed is tried again next time.
      if (p !== undefined && (p.author === undefined || p.ko !== undefined)) store?.set(url.href, p);
      return p;
    })
    .catch(() => undefined);
  if (linkTitles.size > 2000) linkTitles.clear();
  linkTitles.set(url.href, job);
  return job;
}

/**
 * How a chat link is shown: a page by its title; a tweet like a quoted chat line, its author then its words.
 * ko: the tweet's words in Korean ("" when they already are Korean).
 */
export type LinkPreview = { title: string; author?: string; ko?: string };

/** Previews kept across restarts (a tweet's translation costs a model call), and the translator for tweets. */
export type LinkPreviewStore = { get: (url: string) => LinkPreview | undefined; set: (url: string, preview: LinkPreview) => void; translate?: (text: string) => Promise<string | undefined> };
// translate: Korean for the words, "" when they already are Korean, undefined on failure.

/** A JSON file of previews by URL, written whole through tmp+rename; the newest 5000 are kept. */
export function fileLinkPreviewStore(file: string, translate?: (text: string) => Promise<string | undefined>): LinkPreviewStore {
  let cache: Map<string, LinkPreview> | undefined;
  const load = () => {
    if (cache) return cache;
    try { cache = new Map(Object.entries(JSON.parse(readFileSync(file, "utf8")) as Record<string, LinkPreview>)); } catch { cache = new Map(); }
    return cache;
  };
  return {
    get: (url) => load().get(url),
    set: (url, preview) => {
      const c = load();
      c.delete(url);
      c.set(url, preview);
      while (c.size > 5000) c.delete(c.keys().next().value as string);
      try {
        const tmp = `${file}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify(Object.fromEntries(c)));
        renameSync(tmp, file);
      } catch { /* the in-memory copy still serves this run */ }
    },
    ...(translate === undefined ? {} : { translate }),
  };
}
const isTweet = (url: URL) => /^(mobile\.)?(x|twitter)\.com$/i.test(url.hostname.replace(/^www\./, "")) && /^\/[^/]+\/status\/\d+/.test(url.pathname);
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * A tweet's author and words from X's public embed syndication (x.com pages give crawlers no text, and oEmbed is paid).
 * The token is the one X's own embed script derives from the id.
 */
async function tweetPreview(url: URL, translate?: (text: string) => Promise<string | undefined>): Promise<LinkPreview | undefined> {
  const id = /\/status\/(\d+)/.exec(url.pathname)?.[1];
  if (id === undefined) return undefined;
  const token = ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, "");
  const res = await fetch(`https://cdn.syndication.twimg.com/tweet-result?id=${id}&token=${token}`, { signal: AbortSignal.timeout(6000) });
  if (!res.ok) return undefined;
  const o = (await res.json()) as { text?: string; display_text_range?: [number, number]; user?: { screen_name?: string } };
  if (typeof o.text !== "string" || o.user?.screen_name === undefined) return undefined;
  const shown = o.display_text_range === undefined ? o.text : [...o.text].slice(o.display_text_range[0], o.display_text_range[1]).join("");
  const text = unescapeHtml(shown).replace(/\s*https:\/\/t\.co\/\S+/g, "").replace(/\s+/g, " ").trim();
  const preview: LinkPreview = { title: clip(text === "" ? "(미디어)" : text, 160), author: `@${o.user.screen_name}` };
  if (text === "") return { ...preview, ko: "" };
  // The translator answers "" for words already in Korean, undefined when it failed.
  const ko = await translate?.(text).catch(() => undefined);
  return ko === undefined ? preview : { ...preview, ko: clip(ko.replace(/\s+/g, " ").trim(), 160) };
}

async function pageTitle(url: URL): Promise<string | undefined> {
  {
    const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(6000), headers: { "user-agent": "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)", accept: "text/html" } });
    if (!res.ok || !(res.headers.get("content-type") ?? "").includes("html") || res.body === null) return undefined;
    let html = "";
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    while (html.length < 300_000) {
      const { done, value } = await reader.read();
      if (done) break;
      html += decoder.decode(value, { stream: true });
      if (/<\/head>/i.test(html)) break;
    }
    await reader.cancel().catch(() => {});
    const meta = /<meta[^>]+(?:property|name)=["']og:title["'][^>]*>/i.exec(html)?.[0];
    const og = meta === undefined ? undefined : /content=["']([^"']*)["']/i.exec(meta)?.[1];
    const title = (og ?? /<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1] ?? "").replace(/\s+/g, " ").trim();
    if (title === "") return undefined;
    const text = unescapeHtml(title);
    return clip(text, 90);
  }
}

/** The message list of a chat page: what came in on the right, what the thread said on the left, each turn's tool calls as a small surface on the left under the event that started the turn. */
/**
 * The threads whose questions this conversation shows: its own, and those of other threads whose messages were also
 * recorded here (a mail or feed thread speaking to the user in their main conversation), so the answer buttons sit there too.
 */
export function askedHere(log: readonly { direction: "in" | "out"; event: Event }[], self: string): Set<string> {
  const ids = new Set([self]);
  for (const { direction, event } of log) if (direction === "out" && event.threadId !== undefined) ids.add(event.threadId);
  return ids;
}

const dayKey = (at: Date) => at.toLocaleDateString("en-CA", { timeZone: "Asia/Seoul" });
const SAFE_ID = /^[A-Za-z0-9_-]+$/;

/** The cards a card news message carries; none for any other message. */
const cardsOf = (e: Event): NewsCard[] => {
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

/**
 * Starts the panel on 127.0.0.1. Every request needs the cookie that the one-time URL (?token=) sets, except that URL itself.
 * webBuild: the build of the web process that serves the pages (web.ts); undefined while this process serves its own.
 */
export async function startPanel(options: { port: number; deps: PanelDeps; webBuild?: () => string | undefined; token?: string; log?: (message: string) => void; uploadDir?: string; linkPreviews?: LinkPreviewStore; quickReplies?: QuickReplies; feedforward?: Feedforward; readMarks?: ReadMarks; keep?: Keep; /** How often a live stream looks for a change; a page that reads files or an outside service: every fourth time. */ beatMs?: number; /** Told of each answer once it is sent, and how long it took. */ answered?: (path: string, ms: number) => void }): Promise<Panel> {
  const keep = options.keep ?? keepNothing;
  const beatMs = options.beatMs ?? 1000;
  /** The user's slips on every canvas and the shelf. file: where the picture one was given is kept; the browser is told only its address. gone: when it was thrown away; put again until SLIP_UNDO later, it is back whole. */
  const slips = keep<Slip & { file?: string; gone?: number }>("canvas-slips", 5_000);
  const token = options.token ?? randomBytes(24).toString("base64url");
  // The agent's own browser is logged in too, so it can open the panel, look at it and judge its own UI.
  browserHub.authorize(COOKIE, token);
  const log = options.log ?? ((m) => console.error(m));
  let clientErrors = { minute: 0, count: 0 };
  let ownBuild: string | undefined;
  const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const send = (res: ServerResponse, status: number, type: string, body: string, headers: Record<string, string> = {}) => res.writeHead(status, { "Content-Type": `${type}; charset=utf-8`, "Cache-Control": "no-store", ...headers }).end(body);
  // Read marks are for the threads read here: a Telegram or Discord conversation is read in its own app, which never tells us.
  const marks = options.readMarks ?? new ReadMarks();
  const counted = new Map<string, { key: string; count: number }>();
  const unreadCounts = (): Record<string, number> => {
    const out: Record<string, number> = {};
    // An ended topic counts too while it can still be listed: its last message is usually the result.
    const topics = options.deps.endedThreads().filter((t) => isTopic(t) && Date.now() - Date.parse(t.endedAt) < TOPIC_LINGER_MS).map((t) => ({ id: t.id, origin: t.origin, lastActivity: t.endedAt }));
    for (const t of [...options.deps.threads(), ...topics]) {
      if (t.origin.interface !== "WebChat") continue;
      const at = marks.at(t.id);
      // The sidebar is drawn every second: a thread that has not moved since it was read, or since the last count, is not read again.
      if (t.lastActivity !== undefined && t.lastActivity <= at) continue;
      const key = `${t.lastActivity ?? ""}|${at}`;
      let hit = t.lastActivity === undefined ? undefined : counted.get(t.id);
      if (hit?.key !== key) {
        hit = { key, count: unreadOf(options.deps.conversation(t.id)?.log ?? [], at).count };
        counted.set(t.id, hit);
      }
      if (hit.count > 0) out[t.id] = hit.count;
    }
    return out;
  };
  // Once a guest thread is a conversation it stays one, so only the others' logs are read again.
  const guests = new Set<string>();
  const listsGuest = (id: string): boolean => {
    if (!guests.has(id) && guestTalk(options.deps.conversation(id)?.log ?? [])) guests.add(id);
    return guests.has(id);
  };
  const sidebarJson = () => {
    const waiting = new Map<string, number>();
    const requests = options.deps.requests();
    for (const r of requests) waiting.set(r.threadId ?? "", (waiting.get(r.threadId ?? "") ?? 0) + 1);
    // 할 일: everything any thread waits on the user for (questions, decisions, deploy approvals), shown under the chat whatever thread is on screen.
    const titles = new Map(options.deps.threads().map((t) => [t.id, withTitle(options.deps, t).title]));
    const todos = requests.map((r) => ({ ...r, ...(r.threadId === undefined ? {} : { threadTitle: titles.get(r.threadId) ?? r.threadId }) }));
    const dispatches = options.deps.dispatches?.() ?? [];
    const row = <T extends { id: string; origin: { interface: string } }>(t: T) => ({ ...withTitle(options.deps, t), ...(isGuestOrigin(t.origin) && listsGuest(t.id) ? { guest: true } : {}) });
    const unread = unreadCounts();
    const forest = threadForest(options.deps.threads().map(row), options.deps.endedThreads().map((t) => ({ ...row(t), unread: unread[t.id] !== undefined })), waiting, dispatches);
    const running = dispatches.filter((d) => d.finishedAt === undefined).map((d) => d.id);
    const main = options.deps.mainThread?.() ?? [];
    const mine = options.deps.userTodos?.() ?? [];
    return JSON.stringify({ ...forest, main, todos, mine, events: options.deps.calendar?.() ?? [], waiting: Object.fromEntries(waiting), unread, busy: [...new Set([...options.deps.busy(), ...running, ...(options.deps.codeTasks?.() ?? []).filter((t) => t.running).map((t) => t.threadId)])] });
  };
  /** When the last n entries of a log began (ms): an entry copied in from another thread may be older than those around it. */
  const startOf = (log: readonly { event: Event }[], n: number): number => log.slice(-n).reduce((min, x) => Math.min(min, Date.parse(x.event.createdAt)), Date.now());
  // What a thread's view is drawn from, cheaply: it moves whenever /api/threads/<id>/view would answer differently.
  // Tool calls are read only while a turn runs (they change without the log changing only then).
  const threadStamp = async (id: string): Promise<string> => {
    const thread = options.deps.conversation(id);
    if (!thread) {
      const d = options.deps.dispatches?.().find((x) => x.id === id);
      if (!d) return "none";
      // A running dispatch's calls are only in its fork session; until it ends its view is checked every two seconds.
      return d.finishedAt === undefined ? `run:${Math.floor(Date.now() / 2000)}` : `done:${d.finishedAt}`;
    }
    const busy = options.deps.busy().has(id);
    let calls = "";
    if (busy) {
      calls = String(countCalls(await options.deps.toolCalls(id, startOf(thread.log, VIEW_TAIL)).catch(() => new Map<string, ToolCall[]>())));
    }
    const lastEvent = thread.log[thread.log.length - 1]?.event.id ?? "";
    const asked = askedHere(thread.log, id);
    return JSON.stringify([thread.open, thread.log.length, lastEvent, createHash("sha1").update(JSON.stringify(thread.ui ?? [])).digest("base64url"), busy, options.deps.composing(id), calls, options.deps.requests().filter((r) => r.threadId !== undefined && asked.has(r.threadId)).map((r) => [r.id, ...(r.layers ?? []).map((l) => `${l.sha}${l.held ?? ""}`)]), composerInfo(options.deps, thread), marks.cards(id), (options.deps.codeTasks?.() ?? []).filter((t) => t.threadId === id).map((t) => (t.running ? [t.id, options.deps.codeTaskStamp?.(t.id), t.progress?.at] : t.id))]);
  };
  /** What the work pane can show: everything running, then the latest to have worked, up to WORK_SOURCES; asked: listed however old (the chat on screen, the desk shown). */
  const workSources = (...asked: (string | undefined)[]): WorkSource[] => {
    const busy = options.deps.busy();
    const threads = [
      ...options.deps.threads().map((t) => ({ id: t.id, at: t.lastActivity ?? t.createdAt ?? "", running: busy.has(t.id) })),
      ...options.deps.endedThreads().map((t) => ({ id: t.id, at: t.endedAt, running: false })),
    ].map((t) => ({ ...t, kind: "thread" as const, threadId: t.id, title: options.deps.threadTopic?.(t.id) ?? options.deps.threadTitle?.(t.id) ?? t.id }));
    const tasks = (options.deps.codeTasks?.() ?? []).map((t) => ({ id: t.id, at: t.startedAt, running: t.running, kind: "task" as const, threadId: t.threadId, title: t.title }));
    return [...threads, ...tasks]
      .sort((a, b) => Number(b.running) - Number(a.running) || b.at.localeCompare(a.at))
      .filter((s, i) => s.running || i < WORK_SOURCES || asked.includes(s.id))
      .map(({ at: _at, ...s }) => s);
  };
  /** Where a conversation stands: the user's last words, rhobot's last since then (a question is among asks, not said twice), and what waits on the user. */
  const talkIn = (threadId: string): Pick<WorkLog, "heard" | "said" | "asks" | "layout" | "apps"> => {
    const conversation = options.deps.conversation(threadId);
    const log = conversation?.log ?? [];
    const words = (e: Event | undefined, as: (text: string) => string) => (e === undefined ? undefined : { id: e.id, at: new Date(e.createdAt).toISOString(), text: as(textOf(e.payload) ?? "") });
    const from = log.findLastIndex((x) => x.direction === "in" && USER_TYPES.has(x.event.type) && textOf(x.event.payload) !== undefined);
    const heard = words(log[from]?.event, slip);
    const said = words(log.slice(from + 1).findLast((x) => readable(x) && (textOf(x.event.payload) ?? "") !== "" && (x.event.payload as { request?: unknown }).request === undefined)?.event, maskSecrets);
    const here = askedHere(log, threadId);
    const layout = options.deps.layout?.(threadId);
    // Not before it has a root: createSurface may come ahead of what is in it.
    const apps = foldSurfaces(conversation?.ui ?? []).flatMap((s) => (s.window === undefined || !s.components.has("root") ? [] : [{ id: s.id, title: s.window, rev: s.rev, components: [...s.components.values()], dataModel: s.dataModel }]));
    return { apps, ...(heard === undefined ? {} : { heard }), ...(said === undefined ? {} : { said }), ...(layout === undefined ? {} : { layout }), asks: options.deps.requests().filter((r) => r.threadId !== undefined && here.has(r.threadId)) };
  };
  /** Moves when a source's calls do, or when its conversation does. */
  const workStamp = async (s: WorkSource): Promise<string> => {
    const { heard, said, asks, layout, apps = [] } = talkIn(s.threadId);
    const talk = [heard?.id, said?.id, layout?.id, ...apps.map((a) => `${a.id}@${a.rev}`), ...asks.flatMap((r) => [r.id, ...(r.layers ?? []).map((l) => `${l.sha}${l.held ?? ""}`)])].join();
    if (s.kind === "task") return `${s.running}:${options.deps.codeTaskStamp?.(s.id) ?? ""}:${talk}`;
    const log = options.deps.conversation(s.id)?.log ?? [];
    const last = log.at(-1)?.event.id ?? "";
    return `${s.running}:${last}:${talk}:${s.running ? countCalls(await options.deps.toolCalls(s.id, startOf(log, VIEW_TAIL)).catch(() => new Map<string, ToolCall[]>())) : ""}`;
  };
  /** Every tool known, in its place in the toolbox. */
  const toolFiles = (): ToolFile[] => {
    const box = options.deps.toolbox?.();
    const file = (t: { name: string; description?: string }, cli: boolean): ToolFile => ({ path: placeOf(t.name), about: firstSentence(t.description ?? ""), text: t.description ?? "", ...(cli ? { cli: true } : {}) });
    return box === undefined ? [] : [...box.own.map((t) => file(t, t.cli)), ...box.remote.map((t) => file(t, true))];
  };
  /** whole: every turn the thread had, else those its latest entries reach. */
  const workTurns = async (s: WorkSource, whole: boolean) => {
    if (s.kind === "task") return [{ key: "", calls: (await options.deps.codeTaskCalls?.(s.id)) ?? [] }];
    const log = options.deps.conversation(s.id)?.log ?? [];
    const events = new Map(log.filter((x) => x.direction === "in").map(({ event }) => [event.id, event]));
    return [...(await options.deps.toolCalls(s.id, whole ? undefined : startOf(log, VIEW_TAIL)))].map(([ev, calls]) => {
      const event = events.get(ev);
      const shot = (i: number) => `/api/threads/${encodeURIComponent(s.id)}/shot?ev=${encodeURIComponent(ev)}&i=${i}`;
      if (event === undefined) return { key: ev, calls, shot };
      const title = (event.payload as { title?: unknown } | null)?.title;
      return { key: ev, calls, shot, at: new Date(event.createdAt).toISOString(), text: textOf(event.payload) ?? sysLine(event)?.parts.map((p) => p.t).join("") ?? (typeof title === "string" ? `${event.type} · ${title}` : event.type) };
    });
  };
  /** The thread's coding tasks this stretch of its log shows, with their calls: the running ones, and the finished ones whose report is in it. */
  const jobsOf = async (id: string, log: readonly { direction: "in" | "out"; event: Event }[]): Promise<Job[]> =>
    Promise.all((options.deps.codeTasks?.() ?? [])
      .filter((t) => t.threadId === id && (t.running || jobReport(log, t.id) !== undefined))
      .map(async (t) => ({ id: t.id, title: t.title, startedAt: t.startedAt, running: t.running, ...(t.progress === undefined ? {} : { progress: t.progress }), calls: await (options.deps.codeTaskCalls?.(t.id) ?? Promise.resolve([])).catch(() => []) })));
  const projectRows = (): ProjectRow[] => {
    const busy = new Set([...options.deps.busy(), ...(options.deps.codeTasks?.() ?? []).filter((t) => t.running).map((t) => t.threadId)]);
    const asking = new Set(options.deps.requests().map((r) => r.threadId));
    return (options.deps.projects?.() ?? []).map((p) => ({ ...p, busy: p.threads.some((t) => busy.has(t)), asks: p.threads.some((t) => asking.has(t)), links: options.deps.notes?.page(p.uuid ?? p.path.replace(/\.md$/, ""))?.links ?? {} }));
  };
  /** What a page is drawn from, as a stamp that moves when the page would look different. */
  const pageStamp = async (name: string): Promise<string> => {
    const stamp = (shown: unknown) => createHash("sha1").update(JSON.stringify(shown) ?? "").digest("base64url");
    const [kind, id] = name.split("/") as [string, string | undefined];
    if (kind === "amp" && id !== undefined) {
      const [doc] = await Promise.all([ampThread(id), ampThreads()]);
      return stamp([doc.md, doc.error, ampTitle(id), ampHeader(id, ampMeta(id, log))]);
    }
    if (kind === "amp") {
      const { threads, error } = await ampThreads();
      return stamp([threads, error]);
    }
    if (kind === "cc" && id !== undefined) {
      const s = options.deps.remote?.sessions().find((x) => x.id === id);
      return s === undefined ? "none" : stamp([s, ccHeader(s), options.deps.remote?.transcript(id)]);
    }
    if (kind === "cc") return stamp(ccRows(options.deps.remote?.sessions() ?? []));
    if (kind === "notes") return stamp(options.deps.notes?.stamp(name.slice("notes/".length)));
    if (kind === "bookmarks") return stamp(options.deps.bookmarkStamp?.());
    if (kind === "news") return stamp(options.deps.whatsNew?.() ?? []);
    if (kind === "followers") return stamp(options.deps.followers?.() ?? []);
    if (kind === "projects") return stamp(projectRows());
    if (kind === "slips") return stamp(slips.values());
    if (kind === "status") return stamp(statusPage(options.deps));
    if (kind === "journal") return stamp(options.deps.journal(100));
    // The sources' last poll times move every few seconds with nothing else new: they are read along with a real change.
    const { sources, ...rest } = await connections(options.deps);
    return stamp([rest, sources.map(({ lastPollAt: _, ...x }) => x)]);
  };
  // JSON the page reads again on a change: an unchanged body answers 304 with no body, and the browser hands fetch its cached copy.
  /** timing: phase → ms, sent as Server-Timing so the browser's network panel (or a fetch) shows where a slow view spends its time. */
  const sendPolled = (req: IncomingMessage, res: ServerResponse, body: string, timing?: Record<string, number>) => {
    const t0 = Date.now();
    const tag = `"${createHash("sha1").update(body).digest("base64url")}"`;
    const st = (extra: Record<string, number>): Record<string, string> => timing === undefined ? {} : { "Server-Timing": Object.entries({ ...timing, ...extra }).map(([k, v]) => `${k};dur=${v}`).join(", ") };
    if (req.headers["if-none-match"] === tag) return void res.writeHead(304, { ETag: tag, "Cache-Control": "no-cache", ...st({ hash: Date.now() - t0 }) }).end();
    // A thread's view is mostly repeated HTML: gzip shrinks it several times over.
    if (body.length > 16_384 && /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""))) {
      const hashed = Date.now() - t0;
      const zipped = gzipSync(body, { level: 4 });
      return void res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Content-Encoding": "gzip", Vary: "Accept-Encoding", ETag: tag, "Cache-Control": "no-cache", ...st({ hash: hashed, gzip: Date.now() - t0 - hashed }) }).end(zipped);
    }
    send(res, 200, "application/json", body, { ETag: tag, "Cache-Control": "no-cache", ...st({ hash: Date.now() - t0 }) });
  };
  /** Uploaded files waiting for the send that names them: token → the line the message carries. */
  const uploads = keep<string>("panel-uploads");
  /** One-time login codes → expiry (ms). */
  const loginCodes = keep<number>("panel-login-codes");
  const readJson = (req: IncomingMessage, max = MAX_BODY) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      let size = 0;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > max) reject(new Error("body too large"));
        else chunks.push(c);
      });
      req.on("end", () => {
        try {
          const value = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
          if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("body must be a JSON object");
          resolve(value as Record<string, unknown>);
        } catch (error) {
          reject(error);
        }
      });
      req.on("error", reject);
    });

  const server: Server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const port = (server.address() as AddressInfo).port;
      // A rebinding page reaches 127.0.0.1 under its own hostname; only our own host names pass.
      if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host ?? "")) return void send(res, 403, "text/plain", "bad host");
      if (req.method === "GET" && url.pathname === "/" && url.searchParams.has("token")) {
        if (!same(url.searchParams.get("token") ?? "", token)) return void send(res, 401, "text/plain", "unauthorized");
        return void res.writeHead(302, { Location: "/", "Set-Cookie": `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`, "Cache-Control": "no-store" }).end();
      }
      if (req.method === "GET" && url.pathname === "/" && url.searchParams.has("login")) {
        const code = url.searchParams.get("login") ?? "";
        const expires = loginCodes.get(code);
        loginCodes.delete(code);
        if (expires === undefined || expires < Date.now()) return void send(res, 401, "text/plain", "login link expired or used");
        // Opened from a chat app the request is cross-site, so a Strict cookie would not ride a redirect: a page that moves on itself makes the next load same-site.
        return void send(res, 200, "text/html", '<!doctype html><meta http-equiv="refresh" content="0;url=/"><a href="/">panel</a>', { "Set-Cookie": `${COOKIE}=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=31536000`, "Cache-Control": "no-store" });
      }
      // The supervisor's health probe: says only that the process serves requests, so it needs no cookie.
      if (req.method === "GET" && url.pathname === "/healthz") return void send(res, 200, "text/plain", "ok");
      // A dev server's page has an opaque origin and so no cookie: the key in its path is its pass, to that server alone.
      const dev = DEV_PATH.exec(url.pathname);
      if (dev !== null) {
        const at = options.deps.devPort?.(dev[1] ?? "");
        if (at === undefined) return void send(res, 404, "text/plain", "no such dev server");
        return forwardDev(req, res, { port: at, base: `/api/dev/${dev[1]}/`, path: `${dev[2]}${url.search}` });
      }
      if (!hasPanelCookie(req, token)) return refuse(req, res);
      const began = performance.now();
      if (options.answered) res.on("finish", () => options.answered?.(url.pathname, performance.now() - began));
      if (await servePages(req, res, url.pathname, log)) return;
      if (req.method === "GET" && url.pathname === "/api/sidebar") return void sendPolled(req, res, sidebarJson());
      // The live summary: the sidebar and the browser tabs in full (both small), and for the thread and the page on screen
      // only a stamp that moves when their view would; the browser fetches the view itself when the stamp moves. Nothing is
      // sent while nothing changes, so an idle panel makes no requests at all.
      if (req.method === "GET" && url.pathname === "/api/stream") {
        const thread = url.searchParams.get("thread") ?? undefined;
        const pages = [...new Set(url.searchParams.getAll("page"))];
        const work = url.searchParams.get("work") ?? undefined;
        if (pages.length > PAGES_MAX || !pages.every((p) => PAGE_NAME.test(p))) return void send(res, 400, "text/plain", "no such page");
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
        const last = new Map<string, string>();
        // of: which one, where a kind has several (the pages).
        const push = (kind: string, body: string, of = kind) => {
          if (last.get(of) === body) return;
          last.set(of, body);
          res.write(`event: ${kind}\ndata: ${body}\n\n`);
        };
        let askedBuild = false;
        // Bundling the app takes a second of processor time: only when no web process serves the pages, once per stream (a failure is logged once, not every beat).
        const buildHere = () => {
          if (!askedBuild) void pagesBuild().then((id) => (ownBuild = id), (error: unknown) => log(`panel: build id failed: ${error instanceof Error ? error.message : String(error)}`));
          askedBuild = true;
          return ownBuild;
        };
        let running = false;
        let beats = 0;
        const tick = async () => {
          if (running) return;
          running = true;
          try {
            // The build the page should be running: a deploy replaces the process that serves the pages, and a page whose
            // first build differs reloads itself (hot reload without polling).
            const build = options.webBuild?.() ?? buildHere();
            if (build !== undefined) push("build", JSON.stringify({ id: build }));
            push("sidebar", sidebarJson());
            push("tabs", JSON.stringify(browserHub.list()));
            if (options.deps.scrum) push("scrum", JSON.stringify({ stamp: options.deps.scrum.stamp() }));
            if (work !== undefined) {
              const sources = workSources(work, thread);
              const s = sources.find((x) => x.id === work);
              push("work", JSON.stringify({ sources, ...(s === undefined ? {} : { id: s.id, stamp: await workStamp(s) }) }));
            }
            if (thread !== undefined) push("thread", JSON.stringify({ id: thread, stamp: await threadStamp(thread) }));
            if (++beats % 25 === 0) res.write(": keepalive\n\n");
          } catch (error) {
            log(`panel: stream tick failed: ${error instanceof Error ? error.message : String(error)}`);
          } finally {
            running = false;
          }
        };
        void tick();
        const timer = setInterval(() => void tick(), beatMs);
        // Each page's stamp on a timer of its own: Settings may wait seconds on Jira, which must not hold the sidebar or another page back.
        const pageTimers = pages.map((name) => {
          let stamping = false;
          const tickPage = async () => {
            if (stamping) return;
            stamping = true;
            try {
              push("page", JSON.stringify({ name, stamp: await pageStamp(name) }), `page ${name}`);
            } catch (error) {
              // Forgotten, so the page is told to read again once it can be read.
              last.delete(`page ${name}`);
              log(`panel: stamp of page ${name} failed: ${error instanceof Error ? error.message : String(error)}`);
            } finally {
              stamping = false;
            }
          };
          void tickPage();
          // Status and Journal are in memory; the others read the keychain, files or an outside CLI's cache.
          return setInterval(() => void tickPage(), name === "status" || name === "journal" ? beatMs : 4 * beatMs);
        });
        req.on("close", () => {
          clearInterval(timer);
          pageTimers.forEach(clearInterval);
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/tools") return void sendPolled(req, res, JSON.stringify({ dirs: toolDirs(toolFiles(), options.deps.toolbox?.().servers ?? []) }));
      if (req.method === "GET" && url.pathname === "/api/work") {
        const id = url.searchParams.get("id") ?? undefined;
        const s = workSources(id).find((x) => x.id === id);
        if (s === undefined) return void send(res, 404, "text/plain", "no such work");
        const n = Number(url.searchParams.get("n") ?? "120");
        // Read before the calls, so a call made meanwhile leaves a newer stamp that reads again.
        const stamp = await workStamp(s);
        // One catalog for every search in the record.
        let files: ToolFile[] | undefined;
        const entriesOf = async (whole: boolean) => workEntries(await workTurns(s, whole), s.running, { tool: shortTool, describe: describeCall, view: resultView, hidden: HIDDEN_TOOLS, tools: () => (files ??= toolFiles()), ...(options.deps.notes ? { place: options.deps.notes.place } : {}) }, Number.isFinite(n) && n > 0 ? Math.floor(n) : 120);
        // The latest turns usually fill the record; when they do not, the older ones are read too.
        const recent = await entriesOf(false);
        const shown = recent.more > 0 || s.kind === "task" ? recent : await entriesOf(true);
        const view: WorkLog = { id: s.id, stamp, running: s.running, ...shown, ...talkIn(s.threadId) };
        return void sendPolled(req, res, JSON.stringify(view));
      }
      const shotPath = /^\/api\/threads\/([A-Za-z0-9_-]+)\/shot$/.exec(url.pathname);
      if (req.method === "GET" && shotPath) {
        const at = options.deps.conversation(shotPath[1] as string)?.log.find((x) => x.event.id === url.searchParams.get("ev"))?.event.createdAt;
        const calls = (await options.deps.toolCalls(shotPath[1] as string, at === undefined ? undefined : Date.parse(at)).catch(() => new Map<string, ToolCall[]>())).get(url.searchParams.get("ev") ?? "");
        const m = /^data:([^;,]+);base64,(.*)$/s.exec(calls?.[Number(url.searchParams.get("i"))]?.result?.image ?? "");
        if (!m) return void send(res, 404, "text/plain", "no screenshot");
        return void res.writeHead(200, { "Content-Type": m[1] as string, "Cache-Control": "private, max-age=86400" }).end(Buffer.from(m[2] as string, "base64"));
      }
      // An image a message of this thread shows. Only files its own log names are served, never a path from the request.
      const imagePath = /^\/api\/threads\/([A-Za-z0-9_-]+)\/image$/.exec(url.pathname);
      if (req.method === "GET" && imagePath) {
        const ev = url.searchParams.get("ev");
        const entry = options.deps.conversation(imagePath[1] as string)?.log.find((x) => x.event.id === ev && eventImages(x.direction, x.event).length > 0);
        const image = entry && eventImages(entry.direction, entry.event)[Number(url.searchParams.get("i"))];
        if (!image) return void send(res, 404, "text/plain", "no image");
        return void res.writeHead(200, { "Content-Type": image.mime, "X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=86400" }).end(readFileSync(image.path));
      }
      // A file a message of this thread carries, always as a download: a sent HTML file must not run on the panel's origin.
      const filePath = /^\/api\/threads\/([A-Za-z0-9_-]+)\/file$/.exec(url.pathname);
      if (req.method === "GET" && filePath) {
        const ev = url.searchParams.get("ev");
        const entry = options.deps.conversation(filePath[1] as string)?.log.find((x) => x.event.id === ev && eventFile(x.direction, x.event) !== undefined);
        const file = entry && eventFile(entry.direction, entry.event);
        if (!file) return void send(res, 404, "text/plain", "no file");
        const body = file.path === undefined ? Buffer.from(file.content ?? "") : readFileSync(file.path);
        const name = encodeURIComponent(file.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
        return void res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename*=UTF-8''${name}`, "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-cache" }).end(body);
      }
      const videoPath = /^\/api\/threads\/([A-Za-z0-9_-]+)\/(video|still)$/.exec(url.pathname);
      if (req.method === "GET" && videoPath) {
        const entry = options.deps.conversation(videoPath[1] as string)?.log.find((x) => x.event.id === url.searchParams.get("ev"));
        const path = entry && eventFile(entry.direction, entry.event)?.path;
        const mime = videoMime(path);
        if (path === undefined || mime === undefined) return void send(res, 404, "text/plain", "no video");
        if (videoPath[2] === "video") return await sendStretch(req, res, path, mime);
        const still = await (await import("../media/frames.ts")).firstLook(path);
        if (still === undefined) return void send(res, 404, "text/plain", "no picture");
        return void res.writeHead(200, { "Content-Type": "image/jpeg", "X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=86400" }).end(still);
      }
      // The same video cut for streaming, once it is made (media/hls.ts); until then 404, and the player takes the file.
      const streamPath = /^\/api\/threads\/([A-Za-z0-9_-]+)\/hls\/([^/]+)\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && streamPath) {
        const [, id, ev, name] = streamPath as unknown as [string, string, string, string];
        const entry = options.deps.conversation(id)?.log.find((x) => x.event.id === decodeURIComponent(ev));
        const path = entry && eventFile(entry.direction, entry.event)?.path;
        const { STREAM_FILE, streamOf } = await import("../media/hls.ts");
        const dir = path === undefined || videoMime(path) === undefined || !STREAM_FILE.test(name) ? undefined : streamOf(path);
        if (dir === undefined || !existsSync(join(dir, name))) return void send(res, 404, "text/plain", "no stream");
        return await sendStretch(req, res, join(dir, name), name.endsWith(".m3u8") ? "application/vnd.apple.mpegurl" : "video/mp4");
      }
      const viewPath = /^\/api\/threads\/([A-Za-z0-9_-]+)\/view$/.exec(url.pathname);
      if (req.method === "GET" && viewPath) {
        const id = viewPath[1] as string;
        const thread = options.deps.conversation(id);
        const dispatch = thread ? undefined : options.deps.dispatches?.().find((d) => d.id === id);
        if (dispatch) {
          const calls = await (options.deps.dispatchCalls?.(id) ?? Promise.resolve([])).catch(() => []);
          const parentTitle = options.deps.threadTitle?.(dispatch.threadId) ?? dispatch.threadId;
          const header: HeadPart[] = [{ t: `↳ ${parentTitle}`, href: `/threads/${encodeURIComponent(dispatch.threadId)}` }, { t: "여기서 파견" }];
          return void sendPolled(req, res, JSON.stringify({ id, title: `파견 · ${dispatch.title}`, open: dispatch.finishedAt === undefined, kind: "dispatch", header, ...dispatchLog(dispatch, calls), requests: [] }));
        }
        if (!thread) return void send(res, 404, "text/plain", `no thread ${id}`);
        // The stream's stamp, read before the view: the page skips a stamp it already has (a reconnect on every thread
        // switch pushes the current one), and a change during this read leaves a newer stamp that reads again.
        const t0 = Date.now();
        const stamp = await threadStamp(id);
        const t1 = Date.now();
        // The page asks for the latest stretch (tail entries); "이전 대화 더 보기" asks again with a bigger tail.
        const tailParam = Number(url.searchParams.get("tail") ?? VIEW_TAIL);
        const tail = Number.isFinite(tailParam) && tailParam > 0 ? Math.floor(tailParam) : undefined;
        const raw = await options.deps.toolCalls(id, tail === undefined ? undefined : startOf(thread.log, tail)).catch(() => new Map<string, ToolCall[]>());
        const t2 = Date.now();
        // Screenshots stay out of the view (each is hundreds of KB of base64): the page fetches them by URL when shown.
        const tools = new Map([...raw].map(([ev, calls]): [string, ToolCall[]] => [ev, calls.map((c, i) => c.result?.image?.startsWith("data:") ? { ...c, result: { ...c.result, image: `/api/threads/${encodeURIComponent(id)}/shot?ev=${encodeURIComponent(ev)}&i=${i}` } } : c)]));
        const marked = (thread.open ? options.deps.threads() : options.deps.endedThreads().filter(isTopic)).some((t) => t.id === id && t.origin.interface === "WebChat");
        const readAt = marks.at(id);
        const jobs = await jobsOf(id, tail === undefined ? thread.log : thread.log.slice(-tail));
        const shown = logItems(thread.log, tools, thread.ui, { id, title: (t) => options.deps.threadTitle?.(t) ?? t, marks: marked, cardsSeen: marks.cards(id), jobs }, tail);
        if (!thread.open) shown.log.push({ id: "ended", kind: "note", text: "끝난 스레드야. 여기에 보내면 이어서 다시 열리고, 아래에서 다른 모델을 고르면 지금까지를 압축해 이어 가." });
        const busy = options.deps.busy().has(id);
        const composing = thread.open && options.deps.composing(id);
        const lastTurn = thread.log.findLast((x) => (tools.get(x.event.id) ?? []).length > 0);
        const now = busy && lastTurn ? nowDoing(tools.get(lastTurn.event.id) ?? []) : undefined;
        const live: Log = { ...shown, busy, ...(now === undefined ? {} : { now }), ...(composing === false ? {} : { draft: composing }) };
        const t3 = Date.now();
        const body = JSON.stringify({ id, stamp, ...(marked ? { read: { at: readAt, back: unreadOf(thread.log, readAt).back } } : {}), title: titleOf(thread.log) ?? `Thread ${id}`, open: thread.open, header: agentHeader(thread, options.deps.agents?.() ?? []), ...live, requests: options.deps.requests().filter((r) => r.threadId !== undefined && askedHere(thread.log, id).has(r.threadId)), composer: composerInfo(options.deps, thread) });
        return void sendPolled(req, res, body, { stamp: t1 - t0, tools: t2 - t1, render: t3 - t2, rest: Date.now() - t3 });
      }
      // The scrum page: today's board (rows with their letters) and the two submitted-copy panes; edits go straight to the
      // store, so a keypress costs no model turn, and the stream's scrum stamp tells the page to read again.
      // The bookmark inbox page: the same pages as the Telegram Mini App (relay /xb), read from the local copy.
      if (req.method === "GET" && url.pathname === "/api/bookmarks") {
        const read = options.deps.bookmarks;
        if (!read) return void send(res, 404, "text/plain", "no bookmark copy");
        const offset = Number(url.searchParams.get("offset") ?? "0");
        return void send(res, 200, "application/json", JSON.stringify(read({ offset: Number.isFinite(offset) ? offset : 0, query: url.searchParams.get("q") ?? "", sort: url.searchParams.get("sort") ?? "saved" })));
      }
      // A bookmark's photos and videos (the copy keeps only text, where media is a bare t.co link), read when it is opened.
      if (req.method === "GET" && url.pathname === "/api/bookmarks/media") {
        if (!options.deps.bookmarks) return void send(res, 404, "text/plain", "no bookmark copy");
        return void xMedia(url.searchParams.get("id") ?? "").then((m) => send(res, 200, "application/json", JSON.stringify(m)));
      }
      // The 노트 page: the documents right under one (or a search's hits), and one document.
      if (req.method === "GET" && (url.pathname === "/api/notes" || url.pathname === "/api/note")) {
        const notes = options.deps.notes;
        if (!notes) return void send(res, 404, "text/plain", "no notes");
        const q = (url.searchParams.get("q") ?? "").trim();
        if (url.pathname === "/api/notes" && q !== "") return void sendPolled(req, res, JSON.stringify({ hits: notes.search(q) }));
        const id = url.searchParams.get("id") ?? "";
        if (url.pathname === "/api/notes") {
          if (id !== "" && notes.page(id) === undefined) return void send(res, 404, "text/plain", "no such note");
          return void sendPolled(req, res, JSON.stringify({ nodes: notes.children(id) }));
        }
        const note = url.searchParams.get("peek") === "1" ? notes.peek(id) : notes.page(id);
        return void (note === undefined ? send(res, 404, "text/plain", "no such note") : sendPolled(req, res, JSON.stringify(note)));
      }
      // The Inbox widget's mail tab: the inbox read through the mail source's search when the tab opens.
      if (req.method === "GET" && url.pathname === "/api/inbox/mail") {
        const read = options.deps.mail;
        if (!read) return void send(res, 404, "text/plain", "no mail source");
        return void read().then(
          (rows) => (rows === undefined ? send(res, 404, "text/plain", "no mail source") : send(res, 200, "application/json", JSON.stringify({ rows }))),
          (error: unknown) => send(res, 502, "text/plain", error instanceof Error ? error.message : String(error)),
        );
      }
      if (req.method === "GET" && url.pathname === "/api/scrum") {
        const scrum = options.deps.scrum;
        if (!scrum) return void send(res, 404, "text/plain", "no scrum board");
        // The day's first look starts the board from the last one (carryover), as the morning scrum did.
        if (!scrum.hasToday()) scrum.carryover();
        // The last pane shows what was really submitted (LAS), since the user may write or edit it there; the local
        // board's render is only the fallback when LAS has none or cannot be read.
        const panes = scrum.panes();
        const submitted = panes.last.date && options.deps.scrumSubmitted ? await options.deps.scrumSubmitted(panes.last.date) : undefined;
        if (submitted !== undefined) panes.last = { date: panes.last.date, text: submitted };
        return void send(res, 200, "application/json", JSON.stringify({ board: scrum.build(), panes, thread: scrumThread(options.deps.schedules()) }));
      }
      if (req.method === "POST" && url.pathname === "/api/scrum/cmd") {
        const scrum = options.deps.scrum;
        if (!scrum) return void send(res, 404, "text/plain", "no scrum board");
        const body = await readJson(req, MAX_BODY);
        const cmd = typeof body["cmd"] === "string" ? body["cmd"] : "";
        const args = Array.isArray(body["args"]) ? (body["args"] as unknown[]).filter((a): a is string => typeof a === "string") : [];
        const msg = scrum.command(cmd, args);
        return void send(res, msg.startsWith("error:") ? 409 : 200, "application/json", JSON.stringify({ ok: !msg.startsWith("error:"), msg }));
      }
      if (req.method === "POST" && url.pathname === "/api/scrum/sync") {
        const scrum = options.deps.scrum;
        const sync = options.deps.scrumSync;
        if (!scrum || !sync) return void send(res, 404, "text/plain", "no scrum collection");
        if (!scrum.hasToday()) scrum.carryover();
        const lines = await sync();
        const failed = lines.some((l) => l.startsWith("error:"));
        return void send(res, 200, "application/json", JSON.stringify({ ok: !failed, msg: lines.join("\n") }));
      }
      // A view's links all at once: one request per page instead of one per link.
      if (req.method === "POST" && url.pathname === "/api/link-titles") {
        const body = await readJson(req);
        const urls = Array.isArray(body["urls"]) ? [...new Set((body["urls"] as unknown[]).filter((u): u is string => typeof u === "string"))].slice(0, 500) : [];
        const previews = await Promise.all(urls.map((u) => linkTitle(u, options.linkPreviews).catch(() => undefined)));
        const out: Record<string, { title: string; author: string | null; ko: string | null }> = {};
        urls.forEach((u, i) => {
          const p = previews[i];
          if (p?.title) out[u] = { title: p.title, author: p.author ?? null, ko: p.ko || null };
        });
        return void send(res, 200, "application/json", JSON.stringify(out));
      }
      if (req.method === "GET" && url.pathname === "/api/link-title") {
        const preview = await linkTitle(url.searchParams.get("url") ?? "", options.linkPreviews);
        return void send(res, 200, "application/json", JSON.stringify({ title: preview?.title ?? null, author: preview?.author ?? null, ko: preview?.ko || null }));
      }
      if (req.method === "POST" && url.pathname === "/api/chat/quick-replies") {
        const body = await readJson(req);
        const quote = typeof body["quote"] === "string" ? body["quote"] : "";
        const message = typeof body["message"] === "string" ? body["message"] : "";
        if (!options.quickReplies || quote.trim() === "") return void send(res, 200, "application/json", JSON.stringify({ replies: [] }));
        const replies = await options.quickReplies(quote, message).catch((error: unknown) => {
          log(`quick replies failed: ${error instanceof Error ? error.message : String(error)}`);
          return [];
        });
        return void send(res, 200, "application/json", JSON.stringify({ replies }));
      }
      if (req.method === "POST" && url.pathname === "/api/chat/feedforward") {
        const body = await readJson(req);
        const text = typeof body["text"] === "string" ? body["text"].slice(0, 4000) : "";
        const context = typeof body["context"] === "string" ? body["context"] : "";
        const started = Date.now();
        const hints = !options.feedforward || text.trim() === "" ? [] : await options.feedforward(text, context).catch((error: unknown) => {
          log(`feedforward failed: ${error instanceof Error ? error.message : String(error)}`);
          return [];
        });
        // Counts only, the text is unsent: tells "nothing was marked" from "the marks did not show".
        log(`feedforward: ${text.length} chars, ${hints.length} marks (${hints.map((h) => h.ui).join(", ")}) in ${Date.now() - started}ms`);
        return void send(res, 200, "application/json", JSON.stringify({ hints }));
      }
      if (req.method === "GET" && url.pathname === "/api/composer") {
        return void sendPolled(req, res, JSON.stringify(composerInfo(options.deps)));
      }
      if (req.method === "GET" && url.pathname === "/api/amp/threads") {
        return void ampThreads().then((s) => send(res, 200, "application/json", JSON.stringify({ threads: s.threads ?? [], ...(s.error ? { error: s.error } : {}) })));
      }
      if (req.method === "GET" && url.pathname.startsWith("/api/page/amp/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/page/amp/".length));
        if (!AMP_ID.test(id)) return void send(res, 404, "text/plain", "no such Amp thread");
        // The title comes from the list, so the list is read too (cached; only the first read after a restart waits for it).
        return void Promise.all([ampThread(id), ampThreads()]).then(([d]) => {
          const meta = ampMeta(id, log);
          // The model also sits in the composer foot, named and with its provider's logo like a rhobot thread's.
          const composer = meta.model === undefined ? undefined : { model: ampModelId(meta.model), limits: [] };
          send(res, 200, "application/json", JSON.stringify({ title: ampTitle(id), header: ampHeader(id, meta), ...(composer ? { composer } : {}), ...ampLog(d, callsItem, Number(url.searchParams.get("n")) || undefined) }));
        });
      }
      if (req.method === "POST" && url.pathname === "/api/amp/send") {
        if (!(req.headers["content-type"] ?? "").startsWith("application/json")) return void send(res, 415, "text/plain", "send application/json");
        const body = await readJson(req, MAX_BODY);
        const id = typeof body["id"] === "string" ? body["id"] : "";
        const text = typeof body["text"] === "string" ? body["text"].trim() : "";
        if (!AMP_ID.test(id) || text === "") return void send(res, 400, "text/plain", "id and text are required");
        const r = await ampSend(id, text);
        log(r.ok ? `panel: amp send ${id} ok` : `panel: amp send ${id} failed: ${r.error ?? "unknown"}`);
        // 500, not 502: a 502 through the Cloudflare tunnel reads as the tunnel failing and can come back as its error page.
        return void send(res, r.ok ? 200 : 500, r.ok ? "application/json" : "text/plain", r.ok ? JSON.stringify({ ok: true }) : (r.error ?? "send failed"));
      }
      // The Claude Code cloud sessions remote_task started, drawn and sent to like Amp threads.
      const remote = options.deps.remote;
      if (req.method === "GET" && url.pathname === "/api/cc/sessions") {
        return void send(res, 200, "application/json", JSON.stringify({ threads: ccRows(remote?.sessions() ?? []) }));
      }
      if (req.method === "GET" && url.pathname.startsWith("/api/page/cc/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/page/cc/".length));
        const s = CC_ID.test(id) ? remote?.sessions().find((x) => x.id === id) : undefined;
        if (!remote || !s) return void send(res, 404, "text/plain", "no such Claude session");
        return void send(res, 200, "application/json", JSON.stringify({ title: s.title, header: ccHeader(s), composer: { model: "Claude", limits: [] }, ...ccLog(s, remote.transcript(id), callsItem, Number(url.searchParams.get("n")) || undefined) }));
      }
      if (req.method === "POST" && url.pathname === "/api/cc/send") {
        if (!(req.headers["content-type"] ?? "").startsWith("application/json")) return void send(res, 415, "text/plain", "send application/json");
        const body = await readJson(req, MAX_BODY);
        const id = typeof body["id"] === "string" ? body["id"] : "";
        const text = typeof body["text"] === "string" ? body["text"].trim() : "";
        if (!CC_ID.test(id) || text === "") return void send(res, 400, "text/plain", "id and text are required");
        if (!remote) return void send(res, 404, "text/plain", "no remote sessions");
        const r = await remote.send(id, text).then(
          (out) => ((out as { ok?: unknown })?.ok === false ? { ok: false, error: String((out as { error?: unknown }).error ?? "보내기 실패") } : { ok: true }),
          (e: unknown) => ({ ok: false, error: e instanceof Error ? e.message : String(e) }),
        );
        log(r.ok ? `panel: cc send ${id} ok` : `panel: cc send ${id} failed: ${r.error ?? "unknown"}`);
        return void send(res, r.ok ? 200 : 500, r.ok ? "application/json" : "text/plain", r.ok ? JSON.stringify({ ok: true }) : (r.error ?? "send failed"));
      }
      if (req.method === "GET" && url.pathname === "/api/page/news") {
        return void send(res, 200, "application/json", JSON.stringify({ issues: options.deps.whatsNew?.() ?? [] }));
      }
      if (req.method === "GET" && url.pathname === "/api/page/followers") {
        return void send(res, 200, "application/json", JSON.stringify({ days: options.deps.followers?.() ?? [] }));
      }
      if (req.method === "GET" && url.pathname === "/api/page/projects") {
        return void send(res, 200, "application/json", JSON.stringify({ projects: projectRows() }));
      }
      if (req.method === "GET" && url.pathname === "/api/page/storybook") {
        return void send(res, 200, "application/json", JSON.stringify({ story: storybook(options.deps.tools?.() ?? [], (name, input) => handoffItem(name, [{ name, input }], false) ?? callsItem(name, [{ name, input }])) }));
      }
      const pagePath = /^\/api\/page\/(status|settings|journal)$/.exec(url.pathname);
      if (req.method === "GET" && pagePath) {
        // Settings alone needs the connections; the rest answer at once instead of waiting on the keychain and Jira.
        const data = pagePath[1] === "settings" ? await connections(options.deps) : pagePath[1] === "status" ? statusPage(options.deps) : { records: options.deps.journal(100).map((r) => JSON.stringify(r)) };
        return void sendPolled(req, res, JSON.stringify(data));
      }
      if (req.method === "GET" && url.pathname === "/api/slips") {
        const thread = url.searchParams.get("thread");
        return void sendPolled(req, res, JSON.stringify({ slips: slips.values().filter((s) => s.gone === undefined && (s.thread === thread || s.thread === SHELF)).map(({ file: _, ...s }) => s) }));
      }
      if (req.method === "GET" && url.pathname === "/api/slips/image") {
        const file = slips.get(url.searchParams.get("id") ?? "")?.file;
        const type = file === undefined ? undefined : ({ png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" } as Record<string, string>)[file.split(".").pop() ?? ""];
        if (file === undefined || type === undefined || !existsSync(file)) return void send(res, 404, "text/plain", "no image");
        return void res.writeHead(200, { "Content-Type": type, "X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=86400" }).end(readFileSync(file));
      }
      if (req.method === "GET" && url.pathname === "/api/browser/tabs") return void sendPolled(req, res, JSON.stringify(browserHub.list()));
      if (req.method === "GET" && url.pathname === "/api/browser/stream") {
        const tab = url.searchParams.get("tab") ?? "";
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
        const stop = await browserHub.watch(tab, (f) => { res.write(`data: ${JSON.stringify(f)}\n\n`); }).catch((error: unknown) => {
          res.end(`event: error\ndata: ${JSON.stringify(error instanceof Error ? error.message : String(error))}\n\n`);
          return undefined;
        });
        if (stop) req.on("close", stop);
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/browser/input") {
        if (!(req.headers["content-type"] ?? "").startsWith("application/json")) return void send(res, 415, "text/plain", "send application/json");
        const body = await readJson(req);
        const tab = typeof body["tab"] === "string" ? body["tab"] : "";
        await browserHub.input(tab, body as unknown as BrowserInput).catch(() => {});
        return void send(res, 200, "application/json", "{\"ok\":true}");
      }
      if (req.method === "POST" && url.pathname === "/api/client-error") {
        // The panel app's uncaught errors, forwarded so rhobot can find them in its own log (recall source log) instead of
        // the user having to open the browser console. Capped per minute so a render loop cannot flood the log.
        if (!(req.headers["content-type"] ?? "").startsWith("application/json")) return void send(res, 415, "text/plain", "send application/json");
        const body = await readJson(req);
        const minute = Math.floor(Date.now() / 60_000);
        if (clientErrors.minute !== minute) clientErrors = { minute, count: 0 };
        if (++clientErrors.count <= 10) {
          const text = (v: unknown, n: number) => (typeof v === "string" ? v.slice(0, n) : "");
          log(`panel client error at ${text(body["view"], 200)}: ${text(body["message"], 500)}\n${text(body["stack"], 2000)}`);
        }
        return void send(res, 204, "text/plain", "");
      }
      if (req.method === "GET" && url.pathname === "/api/git") {
        if (!options.deps.git) return void send(res, 404, "text/plain", "no git card here");
        const { deploy, queue } = statusPage(options.deps);
        const marks = [deploy?.current, deploy?.good, deploy?.previousGood, deploy?.lastDeploy?.sha, ...queue.map((q) => q.sha)].filter((sha) => sha !== undefined);
        return void send(res, 200, "application/json", JSON.stringify(await options.deps.git.status(marks)));
      }
      if (req.method === "GET" && url.pathname === "/api/git/show") {
        if (!options.deps.git) return void send(res, 404, "text/plain", "no git card here");
        return void send(res, 200, "application/json", JSON.stringify(await options.deps.git.show(url.searchParams.get("sha") ?? "")));
      }
      if (req.method === "GET" && url.pathname === "/api/github/repos") return void send(res, 200, "application/json", JSON.stringify(await (options.deps.githubRepos?.() ?? Promise.resolve([])).catch(() => [])));
      if (req.method === "GET" && url.pathname === "/api/state")return void send(res, 200, "application/json", JSON.stringify(await snapshot(options.deps)));
      // An attached file comes first as its own raw upload (any size, streamed to disk); the send then names it by token.
      if (req.method === "POST" && url.pathname === "/api/chat/upload") {
        // A cross-site page cannot send this content type without a preflight; the cookie is SameSite=Strict besides.
        if (!(req.headers["content-type"] ?? "").startsWith("application/octet-stream")) return void send(res, 415, "text/plain", "send application/octet-stream");
        const line = await saveBlob(options.uploadDir ?? join(tmpdir(), "rhobot-uploads"), url.searchParams.get("name") ?? "file", req);
        const token = randomBytes(12).toString("hex");
        uploads.set(token, line);
        return void send(res, 200, "application/json", JSON.stringify({ token }));
      }
      if (req.method === "POST" && ["/api/jira/login", "/api/jira/site", "/api/mcp/login","/api/gemini-app/login", "/api/gemini-app/complete", "/api/chat/send", "/api/requests/answer", "/api/requests/close", "/api/todos/done", "/api/todos/add", "/api/todos/when", "/api/note", "/api/threads/close", "/api/threads/read", "/api/cards/seen", "/api/ui/action", "/api/ui/edit","/api/deploy/decide", "/api/git/push", "/api/slips"].includes(url.pathname)) {
        // A cross-site form cannot send JSON; the cookie is SameSite=Strict besides.
        if (!(req.headers["content-type"] ?? "").startsWith("application/json")) return void send(res, 415, "text/plain", "send application/json");
        const body = await readJson(req, url.pathname === "/api/chat/send" || url.pathname === "/api/slips" ? MAX_UPLOAD : MAX_BODY);
        const ok = (extra: object = {}) => send(res, 200, "application/json", JSON.stringify({ ok: true, ...extra }));
        try {
          if (url.pathname === "/api/todos/add" || url.pathname === "/api/todos/when") {
            const { id: path, title, when: time } = body;
            const when = typeof time === "string" && time !== "" ? parseWhen(time) : undefined;
            if (typeof time !== "string" || (time !== "" && when === undefined)) return void send(res, 400, "text/plain", "when is not a time");
            const stored = when && formatWhen(when);
            if (url.pathname === "/api/todos/add") {
              if (typeof title !== "string" || title.trim() === "" || !options.deps.todoAdd) return void send(res, 400, "text/plain", "title is empty");
              return void ok({ id: options.deps.todoAdd(title.trim(), stored) });
            }
            if (typeof path !== "string" || !options.deps.todoWhen?.(path, stored)) return void send(res, 409, "text/plain", "no such to-do");
            return void ok();
          }
          if (url.pathname === "/api/jira/login") {
            options.deps.jiraLogin.start(body["force"] === true);
            return void ok();
          }
          if (url.pathname === "/api/gemini-app/login") {
            if (!options.deps.geminiApp) return void send(res, 409, "text/plain", "the Gemini App backend is not set up");
            return void ok(await options.deps.geminiApp.login({ acceptTerms: body["acceptTerms"] === true }));
          }
          if (url.pathname === "/api/gemini-app/complete") {
            if (!options.deps.geminiApp) return void send(res, 409, "text/plain", "the Gemini App backend is not set up");
            if (typeof body["url"] !== "string") return void send(res, 400, "text/plain", "url is required");
            await options.deps.geminiApp.complete(body["url"]);
            return void ok();
          }
          if (url.pathname === "/api/mcp/login") {
            if (typeof body["server"] !== "string") return void send(res, 400, "text/plain", "server is required");
            options.deps.mcpLogin.start(body["server"]);
            return void ok();
          }
          if (url.pathname === "/api/jira/site") {
            if (typeof body["siteId"] !== "string") return void send(res, 400, "text/plain", "siteId is required");
            options.deps.jiraLogin.choose(body["siteId"]);
            return void ok();
          }
          if (url.pathname === "/api/chat/send") {
            const typed = typeof body["text"] === "string" ? body["text"].trim().replace(IMAGE_MARK, "").replace(FILE_MARK, "") : "";
            const dir = options.uploadDir ?? join(tmpdir(), "rhobot-uploads");
            const images = (Array.isArray(body["images"]) ? body["images"] : []).slice(0, 6).filter((x): x is string => typeof x === "string").map((x) => saveUpload(dir, x)).filter((p): p is string => p !== undefined);
            const files = (Array.isArray(body["uploads"]) ? body["uploads"] : []).flatMap((t) => {
              const line = typeof t === "string" ? uploads.get(t) : undefined;
              if (line === undefined) return [];
              uploads.delete(t as string);
              return [line];
            });
            const text = [typed, ...images.map((p) => `[이미지: ${p}]`), ...files].filter((s) => s !== "").join("\n");
            if (!text) return void send(res, 400, "text/plain", "text is required");
            const to = body["newThread"] === true ? { newThread: true as const, ...(body["fresh"] === true ? { fresh: true } : {}) } :typeof body["threadId"] === "string" ? { threadId: body["threadId"] } : undefined;
            if (!to) return void send(res, 400, "text/plain", "threadId or newThread is required");
            const agent = typeof body["agent"] === "string" && body["agent"] !== "" ? body["agent"] : undefined;
            // A message opened from a to-do carries that note's path, so the thread can read and close it.
            const todo = typeof body["todo"] === "string" && /^todo\/[^\s]+\.md$/.test(body["todo"]) && !body["todo"].includes("..") ? body["todo"] : undefined;
            const threadId = await options.deps.chatSend(to, text, agent, todo);
            // What was laid out beside the empty chat goes along with it.
            if (body["newThread"] === true) for (const [id, s] of slips.entries()) if (s.thread === NEW_CHAT) slips.set(id, { ...s, thread: threadId, ...(s.from?.thread === NEW_CHAT ? { from: { ...s.from, thread: threadId } } : {}) });
            return void ok({ threadId });
          }
          if (url.pathname === "/api/slips") {
            if (typeof body["drop"] === "string") {
              const s = slips.get(body["drop"]);
              if (s !== undefined) slips.set(s.id, { ...s, gone: Date.now() });
              slips.prune((x) => x.gone !== undefined && x.gone < Date.now() - SLIP_UNDO);
              return void ok();
            }
            const put = slipOf(body["put"]);
            if (put === undefined) return void send(res, 400, "text/plain", "put (a slip) or drop (its id) is required");
            const { image, ...s } = put;
            const file = image?.startsWith("data:") ? saveUpload(options.uploadDir ?? join(tmpdir(), "rhobot-uploads"), image) : slips.get(s.id)?.file;
            const at = file !== undefined ? `/api/slips/image?id=${s.id}` : image !== undefined && ownImage(image) ? image : undefined;
            if (at === undefined && image !== undefined) return void send(res, 400, "text/plain", "not a picture a slip can hold");
            const kept: Slip = { ...s, ...(at === undefined ? {} : { image: at }) };
            slips.set(s.id, { ...kept, ...(file === undefined ? {} : { file }) });
            return void ok({ slip: kept });
          }
          if (url.pathname === "/api/ui/action") {
            const threadId = body["threadId"];
            const surfaceId = body["surfaceId"];
            if (typeof threadId !== "string" || typeof surfaceId !== "string") return void send(res, 400, "text/plain", "threadId and surfaceId are required");
            if (!options.deps.uiAction(threadId, { surfaceId, action: body["action"], dataModel: body["dataModel"] })) return void send(res, 409, "text/plain", `thread ${threadId} is not open`);
            return void ok();
          }
          if (url.pathname === "/api/ui/edit") {
            // One value per path, not the whole model: what the agent changed meanwhile stays.
            const { threadId, surfaceId, edits } = body;
            if (typeof threadId !== "string" || typeof surfaceId !== "string" || !Array.isArray(edits) || edits.length > 200) return void send(res, 400, "text/plain", "threadId, surfaceId and edits are required");
            const surface = () => foldSurfaces(options.deps.conversation(threadId)?.ui ?? []).find((s) => s.id === surfaceId);
            if (surface() === undefined) return void send(res, 404, "text/plain", `no surface ${surfaceId}`);
            const messages: unknown[] = [];
            for (const e of edits as ({ path?: unknown; value?: unknown } | null)[]) {
              if (typeof e?.path !== "string" || !e.path.startsWith("/") || e.value === undefined) return void send(res, 400, "text/plain", "an edit has a path and a value");
              messages.push(validateA2ui({ version: "1.0", updateDataModel: { surfaceId, path: e.path, value: e.value } }));
            }
            if (!messages.every((m) => options.deps.uiEdit?.(threadId, m) === true)) return void send(res, 409, "text/plain", "끝난 대화라 바꾼 값이 저장되지 않아");
            return void ok({ rev: surface()?.rev });
          }
          if (url.pathname === "/api/git/push") {
            if (!options.deps.git) return void send(res, 409, "text/plain", "no git card here");
            const str = (k: string) => (typeof body[k] === "string" ? (body[k] as string) : undefined);
            // ok false (refused, or git said no) still answers 200: the card shows the output either way.
            return void ok(await options.deps.git.push({ force: body["force"] === true, lease: str("lease"), main: str("main") }));
          }
          const id = body["id"];
          if (typeof id !== "string") return void send(res, 400, "text/plain", "id is required");
          if (url.pathname === "/api/deploy/decide") {
            if (!options.deps.deployDecide?.(id, body["approve"] === true)) return void send(res, 409, "text/plain", `deploy ${id} is not waiting for approval`);
            return void ok();
          }
          if (url.pathname === "/api/threads/read") {
            // upTo: read through that message; from: that message and what follows are unread again. Both are message times.
            const time = (v: unknown) => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : undefined);
            const upTo = time(body["upTo"]);
            const from = time(body["from"]);
            if ((upTo === undefined) === (from === undefined)) return void send(res, 400, "text/plain", "one of upTo or from is required");
            if (![...options.deps.threads(), ...options.deps.endedThreads().filter(isTopic)].some((t) => t.id === id)) return void send(res, 409, "text/plain", `thread ${id} is not open`);
            if (upTo !== undefined) marks.read(id, upTo);
            else marks.unread(id, from as string);
            return void ok({ at: marks.at(id) });
          }
          if (url.pathname === "/api/cards/seen") {
            // id: the thread; message: the card news message in it; seen: how many of its cards, from the first.
            const seen = body["seen"];
            const cards = options.deps.conversation(id)?.log.filter((x) => x.direction === "out" && x.event.id === body["message"]).flatMap((x) => cardsOf(x.event)) ?? [];
            if (cards.length === 0) return void send(res, 409, "text/plain", "no such card news message");
            if (typeof seen !== "number" || !Number.isInteger(seen) || seen < 1 || seen > cards.length) return void send(res, 400, "text/plain", "seen must be a number of its cards");
            marks.sawCards(id, body["message"] as string, seen);
            return void ok();
          }
          if (url.pathname === "/api/threads/close") {
            const result = options.deps.closeThread(id);
            if (!result) return void send(res, 409, "text/plain", `thread ${id} is not open`);
            // Closed by the user's own hand: nothing in it is left to read, so it does not linger as unread.
            marks.read(id, new Date().toISOString());
            return void ok({ result });
          }
          // The user's own hand on a document of the 노트 tree: a part of its text, its title, or a new one inside it.
          if (url.pathname === "/api/note") {
            const notes = options.deps.notes;
            if (!notes) return void send(res, 404, "text/plain", "no notes");
            const { at, old, text, title, inside } = body;
            if (typeof title === "string") {
              if (title.trim() === "") return void send(res, 400, "text/plain", "title is empty");
              if (inside === true) return void ok({ id: notes.create(id, title.trim()) });
              notes.rename(id, title.trim());
              return void ok();
            }
            if (typeof at !== "number" || typeof old !== "string" || typeof text !== "string") return void send(res, 400, "text/plain", "at, old and text are required");
            if (!notes.edit(id, at, old, text)) return void send(res, 409, "text/plain", "that part of the document changed meanwhile");
            return void ok();
          }
          if (url.pathname === "/api/todos/done") {
            if (!options.deps.todoDone?.(id)) return void send(res, 409, "text/plain", `to-do ${id} is not open`);
            return void ok();
          }
          if (url.pathname === "/api/requests/close") {
            if (!options.deps.close(id)) return void send(res, 409, "text/plain", `request ${id} is not open`);
            return void ok();
          }
          // /api/requests/answer
          const text = typeof body["text"] === "string" ? body["text"].trim() : "";
          if (!text) return void send(res, 400, "text/plain", "text is required");
          if (!options.deps.answer(id, text)) return void send(res, 409, "text/plain", `request ${id} is not open or does not take that answer`);
          return void ok();
        } catch (error) {
          return void send(res, 409, "text/plain", error instanceof Error ? error.message : String(error));
        }
      }
      send(res, 404, "text/plain", "not found");
    } catch (error) {
      log(`panel ${req.method} ${req.url}: ${error instanceof Error ? error.stack : String(error)}`);
      if (!res.headersSent) send(res, 500, "text/plain", error instanceof Error ? error.message : "error");
    }
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(options.port, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/?token=${token}`,
    port,
    token,
    loginCode: () => {
      const now = Date.now();
      loginCodes.prune((at) => at < now);
      const code = randomBytes(18).toString("base64url");
      loginCodes.set(code, now + LOGIN_CODE_TTL_MS);
      return code;
    },
    close: () => new Promise<void>((resolve) => { void browserHub.shutdown(); server.close(() => resolve()); server.closeAllConnections(); }),
  };
}
