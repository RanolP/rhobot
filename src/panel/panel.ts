import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { gzipSync } from "node:zlib";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import type { ScrumStore } from "../scrum/store.ts";
import type { FollowerDay } from "./followers.ts";
import type { Project } from "../memory/projects.ts";
import type { NoteRef } from "./notes.ts";
import type { Layer } from "./deploy.ts";
import { linkTitle, type LinkPreviewStore } from "./link-preview.ts";
import { askedHere, callsItem, cardsOf, describeCall, dispatchLog, eventFile, eventImages, handoffItem, HIDDEN_TOOLS, type Job, jobReport, logItems, nowDoing, resultView, shortTool, sysLine, textOf, type ToolCall, USER_TYPES, videoMime } from "./log-items.ts";
import { guestTalk, isTopic, scrumThread, threadForest, titleOf, TOPIC_LINGER_MS } from "./thread-list.ts";
import { FILE_MARK, IMAGE_MARK, saveBlob, saveUpload } from "./uploads.ts";
import type { CalendarEvent, Todo } from "../todo/todos.ts";
import { formatWhen, parseWhen } from "../todo/when.ts";
import type { HeadPart, Log } from "./log-types.ts";
import { COOKIE, hasPanelCookie, pagesBuild, refuse, servePages } from "./pages.ts";
import { browserHub, type BrowserInput } from "../browser/hub.ts";
import { DEV_PATH, forwardDev } from "../code/dev-proxy.ts";
import type { LoginState } from "../jira/login.ts";
import type { McpLoginState } from "../mcp/login.ts";
import type { Parked } from "../orchestrator/sinks.ts";
import type { SourceStatus } from "../sources/status.ts";
import type { DeployQueueItem, DeployRecord, DeployState } from "../supervisor/state.ts";
import type { Dispatch } from "../threads/dispatches.ts";
import { foldSurfaces, validateA2ui } from "../threads/a2ui.ts";
import { isGuestOrigin } from "../threads/origins.ts";
import type { GitStatus } from "./git.ts";
import { firstSentence } from "../cli/index.ts";
import { placeOf, toolDirs, type ToolFile } from "./tool-fs.ts";
import type { Layout } from "./window-list.ts";
import { NEW_CHAT, ownImage, SHELF, type Slip, slipOf } from "./slips.ts";
import { maskSecrets, slip, workEntries, type WorkLog, type WorkSource } from "./work.ts";
import { xMedia } from "../relay/x-media.ts";
import { HandedOver } from "../requests/intake.ts";

type McpRow = { name: string; state: "running" | "idle" | "failed"; lastError?: string; auth?: "not-logged-in" | "ok" | "refresh-failing" };
const MAX_BODY = 64 * 1024;
/** A chat send may carry pasted preview-sized images (base64), so it alone gets a larger body; other files go through /api/chat/upload. */
const MAX_UPLOAD = 16 * 1024 * 1024;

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
  chatSend: (to: { threadId: string } | { newThread: true; fresh?: boolean }, text: string, agent?: string, todo?: string, id?: string) => string | Promise<string>;
  /** The thread a message with this id already went to. */
  chatSent?: (id: string) => string | undefined;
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

/** loginCode: a one-time code for /?login=<code> (LOGIN_CODE_TTL_MS), so a link sent to a chat does not carry the lasting token. */
export type Panel = { url: string; port: number; token: string; loginCode: () => string; close: () => Promise<void> };
export const LOGIN_CODE_TTL_MS = 10 * 60_000;

const withTitle = <T extends { id: string }>(deps: PanelDeps, t: T): T & { title?: string; topic?: string } => {
  const title = deps.threadTitle?.(t.id);
  const topic = deps.threadTopic?.(t.id);
  return { ...t, ...(title === undefined ? {} : { title }), ...(topic === undefined ? {} : { topic }) };
};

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

/**
 * Starts the panel on 127.0.0.1. Every request needs the cookie that the one-time URL (?token=) sets, except that URL itself.
 * webBuild: the build of the web process that serves the pages (web.ts); undefined while this process serves its own, whose
 * build hereBuild tells.
 */
export async function startPanel(options: { port: number; deps: PanelDeps; webBuild?: () => string | undefined; hereBuild?: () => Promise<string>; token?: string; log?: (message: string) => void; uploadDir?: string; linkPreviews?: LinkPreviewStore; quickReplies?: QuickReplies; feedforward?: Feedforward; readMarks?: ReadMarks; keep?: Keep; /** How often a live stream looks for a change; a page that reads files or an outside service: every fourth time. */ beatMs?: number; /** Told of each answer once it is sent, and how long it took. */ answered?: (path: string, ms: number) => void }): Promise<Panel> {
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
  /** Chat messages on their way to a thread, by the id the page gave them. */
  const sending = new Map<string, Promise<string>>();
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
          if (!askedBuild) void (options.hereBuild ?? pagesBuild)().then((id) => (ownBuild = id), (error: unknown) => log(`panel: build id failed: ${error instanceof Error ? error.message : String(error)}`));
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
            // The page sends a message again when it got no answer, under the same id: it gets the answer the first one gets or got.
            const id = typeof body["id"] === "string" && /^[\w-]{8,64}$/.test(body["id"]) ? body["id"] : undefined;
            const before = id === undefined ? undefined : (sending.get(id) ?? options.deps.chatSent?.(id));
            if (before !== undefined) return void ok({ threadId: await before });
            const typed = typeof body["text"] === "string" ? body["text"].trim().replace(IMAGE_MARK, "").replace(FILE_MARK, "") : "";
            const dir = options.uploadDir ?? join(tmpdir(), "rhobot-uploads");
            const images = (Array.isArray(body["images"]) ? body["images"] : []).slice(0, 6).filter((x): x is string => typeof x === "string").map((x) => saveUpload(dir, x)).filter((p): p is string => p !== undefined);
            const tokens = (Array.isArray(body["uploads"]) ? body["uploads"] : []).filter((t): t is string => typeof t === "string");
            const files = tokens.flatMap((t) => uploads.get(t) ?? []);
            // Uploaded to a process that is gone: the message does not go without the file its writer sees on it.
            if (files.length < tokens.length) return void send(res, 409, "text/plain", "첨부한 파일을 다시 올려 줘");
            const text = [typed, ...images.map((p) => `[이미지: ${p}]`), ...files].filter((s) => s !== "").join("\n");
            if (!text) return void send(res, 400, "text/plain", "text is required");
            const to = body["newThread"] === true ? { newThread: true as const, ...(body["fresh"] === true ? { fresh: true } : {}) } :typeof body["threadId"] === "string" ? { threadId: body["threadId"] } : undefined;
            if (!to) return void send(res, 400, "text/plain", "threadId or newThread is required");
            const agent = typeof body["agent"] === "string" && body["agent"] !== "" ? body["agent"] : undefined;
            // A message opened from a to-do carries that note's path, so the thread can read and close it.
            const todo = typeof body["todo"] === "string" && /^todo\/[^\s]+\.md$/.test(body["todo"]) && !body["todo"].includes("..") ? body["todo"] : undefined;
            const sent = Promise.resolve(options.deps.chatSend(to, text, agent, todo, id));
            if (id !== undefined) sending.set(id, sent);
            const threadId = await sent.finally(() => id !== undefined && sending.delete(id));
            for (const t of tokens) uploads.delete(t);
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
          if (error instanceof HandedOver) return void send(res, 503, "text/plain", error.message);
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
