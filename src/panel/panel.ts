import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { gzipSync } from "node:zlib";
import { createWriteStream, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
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
import { SURFACE_SCRIPT } from "./surface-client.ts";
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
import { CONFIRM_SCRIPT, CONFIRM_STYLE } from "./confirm-client.ts";
import { deployCard, foldDeploys, type Layer } from "./deploy.ts";
import type { CallGroup, EventCard, Field, FileRow, HeadPart, Item, Log, Part, Step, SysDetail, Tone } from "./log-types.ts";
import { appBuildId, appBundle } from "./bundle.ts";
import { browserHub, type BrowserInput } from "../browser/hub.ts";
import type { LoginState } from "../jira/login.ts";
import type { McpLoginState } from "../mcp/login.ts";
import type { Parked } from "../orchestrator/sinks.ts";
import type { SourceStatus } from "../sources/status.ts";
import type { DeployQueueItem, DeployRecord, DeployState } from "../supervisor/state.ts";
import type { Dispatch } from "../threads/dispatches.ts";
import { foldSurfaces, type Surface, type UiEntry, validateA2ui } from "../threads/a2ui.ts";
import { isGuestOrigin } from "../threads/guest.ts";
import type { GitStatus } from "./git.ts";
import { firstSentence } from "../sandbox/mcpcli.ts";
import { placeOf, toolDirs, type ToolFile } from "./tool-fs.ts";
import type { Layout } from "./desk.ts";
import { maskSecrets, slip, workEntries, type WorkLog, type WorkSource } from "./work.ts";
import { xMedia } from "../relay/x-media.ts";

export const COOKIE = "rhobot_panel";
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
 * A zip is also unpacked beside it, so its entries can be read without another tool. Returns the line for the message.
 */
export async function saveBlob(dir: string, name: string, source: AsyncIterable<Uint8Array>): Promise<string> {
  const safe = (name.split(/[\\/]/).pop() ?? "").replace(/[\x00-\x1f\]]/g, "").trim().slice(0, 120) || "file";
  const folder = join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}`);
  mkdirSync(folder, { recursive: true });
  const path = join(folder, safe);
  // Streamed to disk, so a file of any size reaches the agent as a path and never rides in a message or in memory.
  await pipeline(source, createWriteStream(path));
  const size = statSync(path).size;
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
  userTodos?: () => { path: string; title: string; description?: string; someday?: boolean }[];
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
  endedThreads: () => { id: string; origin: { interface: string }; agent?: string; parent?: string; endedAt: string }[];
  /** Ends an open thread on the user's say (now, or after its running turn); undefined when no open thread has that id (answered 409). */
  closeThread: (threadId: string) => "archived" | "after-turn" | undefined;
  /** Tool calls of the thread's agent session, keyed by the event whose turn made them. */
  toolCalls: (threadId: string) => Promise<Map<string, ToolCall[]>>;
  /** Dispatches (파견, delegate_task forks), shown as child threads of the thread that sent them; absent: none. */
  dispatches?: () => readonly Dispatch[];
  /** A finished dispatch's own tool calls (from its fork session). */
  dispatchCalls?: (id: string) => Promise<ToolCall[]>;
  /** Coding tasks (code_task and the like), whose tool calls show in the thread that owns them; absent: none. stamp moves when the task's calls do. */
  codeTasks?: () => readonly { id: string; threadId: string; title: string; startedAt: string; running: boolean }[];
  codeTaskStamp?: (id: string) => string | undefined;
  codeTaskCalls?: (id: string) => Promise<ToolCall[]>;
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
/** A thread's calls as a number that moves when one is made and again when it comes back. */
const countCalls = (tools: ReadonlyMap<string, ToolCall[]>): number => {
  let n = 0;
  for (const list of tools.values()) for (const c of list) n += c.result === undefined ? 1 : 2;
  return n;
};
/** How many pages one stream follows: more than there are windows to show them in. */
const PAGES_MAX = 12;
/** The pages /api/stream?page= follows (given once for each): the info pages, and an outside agent's conversation. */
const PAGE_NAME = /^(?:status|bookmarks|settings|journal|news|followers|notes\/.{0,300}|amp|amp\/T-[A-Za-z0-9-]{1,80}|cc|cc\/rt_[0-9a-f]{12})$/;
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

/** How long a finished dispatch stays in the thread list after it ends. */
export const DISPATCH_LINGER_MS = 30 * 60_000;

/** How long a temporary topic (a split-off thread that is not a standing channel, or a Slack mention's thread) stays under its chat in the sidebar after it last moved. */
export const TOPIC_LINGER_MS = 72 * 3_600_000;
/** The same for one that has ended: it shows dimmed this long after its end. */
export const ENDED_TOPIC_LINGER_MS = 3_600_000;

/**
 * kind dispatch: a 파견 (delegate_task fork), not a thread of its own; it stays under its parent while the parent shows.
 * temp: a temporary topic to list under its chat now. Hiding is only this flag going away: the thread stays as it is, and moving again brings it back.
 * A Slack mention's thread (guest) is one too, and keeps the flag for a while after it ends: it ends as soon as it has answered.
 */
type TreeNode = { id: string; title?: string; topic?: string; open: boolean; origin: { interface: string }; agent?: string; auto?: boolean; parent?: string; causeType?: string; channel?: true; temp?: true; widget?: string; kind?: "dispatch"; at: string };
type TreeRow = { node: TreeNode; depth: number };

/**
 * Threads as a caller tree: each thread under the thread whose work opened it. live holds every open thread, with an ended
 * ancestor kept (dimmed) when it has open descendants; ended holds the rest. Roots run most recent first (last activity); children run oldest first, like calls.
 */
export function threadForest(open: readonly { id: string; title?: string; topic?: string; origin: { interface: string }; agent?: string; auto?: boolean; parent?: string; causeType?: string; channel?: boolean; widget?: string; createdAt?: string; lastActivity?: string; guest?: boolean }[], ended: readonly { id: string; title?: string; origin: { interface: string }; agent?: string; parent?: string; endedAt: string; guest?: boolean }[], _waiting: ReadonlyMap<string, number> = new Map(), dispatches: readonly Dispatch[] = [], now = Date.now()): { live: TreeRow[]; ended: TreeRow[] } {
  // A finished dispatch is history: it shows under its parent only for a while after it ends, then leaves the list (its page stays reachable from the parent's report).
  dispatches = dispatches.filter((d) => d.finishedAt === undefined || now - Date.parse(d.finishedAt) < DISPATCH_LINGER_MS);
  const nodes = new Map<string, TreeNode>();
  for (const t of ended) nodes.set(t.id, { id: t.id, ...(t.title === undefined ? {} : { title: t.title }), open: false, origin: t.origin, ...(t.agent === undefined ? {} : { agent: t.agent }), ...(t.parent === undefined ? {} : { parent: t.parent }), at: t.endedAt });
  for (const t of open) nodes.set(t.id, { id: t.id, ...(t.title === undefined ? {} : { title: t.title }), ...(t.topic === undefined ? {} : { topic: t.topic }), open: true, origin: t.origin, ...(t.agent === undefined ? {} : { agent: t.agent }), ...(t.auto ? { auto: true } : {}), ...(t.parent === undefined ? {} : { parent: t.parent }), ...(t.causeType === undefined ? {} : { causeType: t.causeType }), ...(t.channel === true ? { channel: true } : {}), ...(t.widget === undefined ? {} : { widget: t.widget }), at: t.lastActivity ?? t.createdAt ?? "" });
  for (const n of nodes.values()) if (n.open && n.causeType === "thread.split" && n.channel !== true && n.widget === undefined && now - Date.parse(n.at) < TOPIC_LINGER_MS) n.temp = true;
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
export type Job = { id: string; title: string; startedAt: string; running: boolean; calls: ToolCall[] };
/** How many of a running task's latest calls show without opening anything. */
const JOB_RECENT = 5;
function jobItem(j: Job): Item {
  // Pictures the task looked at stay out (hundreds of KB of base64 each, sent again at every step).
  const calls = j.calls.map(({ result, ...c }): ToolCall => {
    if (result === undefined) return c;
    const { image: _image, ...rest } = result;
    return { ...c, result: rest };
  });
  return { id: `job:${j.id}`, kind: "job", title: j.title, startedAt: j.startedAt, ...(j.running ? { recent: calls.slice(-JOB_RECENT).map(stepOf) } : {}), count: calls.length, failed: calls.filter((c) => c.result?.error).length, groups: callGroups(calls) };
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
 * messageId, else the nearest user message before it (the web chat has no message ids). Returns the badges per event id
 * and the reaction events themselves, which then get no row of their own.
 */
export function reactionsOf(log: { direction: "in" | "out"; event: Event }[]): { on: Map<string, string[]>; consumed: Set<string> } {
  const on = new Map<string, string[]>();
  const consumed = new Set<string>();
  log.forEach(({ direction, event }, i) => {
    const p = event.payload as { emoji?: unknown; messageId?: unknown } | null;
    if (direction !== "out" || event.type !== "reaction" || typeof p?.emoji !== "string") return;
    const users = log.slice(0, i).filter((x) => x.direction === "in" && USER_TYPES.has(x.event.type));
    const target = users.find((x) => (x.event.payload as { messageId?: unknown } | null)?.messageId === p.messageId) ?? users[users.length - 1];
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
      const download = sent === undefined ? undefined : { name: sent.name, href: `/api/threads/${encodeURIComponent(view?.id ?? "")}/file?ev=${encodeURIComponent(e.id)}` };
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

/** The floating browser window (PiP): follows the host browser's tabs, paints the screencast on a canvas and sends mouse, wheel and key input back. No backticks or backslashes: it lives in a template string. */
export const BROWSER_SCRIPT = [
  ";(function(){",
  // The agent's own headless browser looking at the panel would see its own screencast inside it, recursively.
  "if(navigator.webdriver)return;",
  // On a phone the window would cover the conversation: it starts folded as the pill until the person opens it.
  "var narrow=window.matchMedia('(max-width: 700px)').matches,opened=false;",
  "var win=null,canvas=null,ctx=null,es=null,cur=null,size={w:1280,h:800},closed={};",
  "function post(b){fetch('/api/browser/input',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)}).catch(function(){});}",
  "function pt(e){var r=canvas.getBoundingClientRect();return {x:Math.round((e.clientX-r.left)*size.w/r.width),y:Math.round((e.clientY-r.top)*size.h/r.height)};}",
  "function btn(e){return e.button===2?'right':e.button===1?'middle':'left';}",
  // dock: the work pane's own place for the window, while that pane shows a thread with a tab open.
  "var dock=null;",
  "function build(){",
  "win=document.createElement('div');",
  "win.style.cssText='position:fixed;right:calc(var(--wk-w,0px) + 1rem);bottom:6.5rem;width:420px;z-index:50;background:var(--surface);border:1px solid var(--border-strong);border-radius:.6rem;box-shadow:0 8px 30px rgba(0,0,0,.35);resize:horizontal;overflow:hidden;min-width:240px;max-width:90vw';",
  "var bar=document.createElement('div');bar.style.cssText='display:flex;gap:.4rem;align-items:center;padding:.3rem .5rem;cursor:move;background:var(--sunken);font-size:.8rem';",
  "var title=document.createElement('span');title.style.cssText='flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';title.textContent='browser';",
  "var x=document.createElement('button');x.textContent='×';x.title='Fold';x.setAttribute('aria-label','Fold the browser window');x.onclick=function(){closed[cur]=true;hide();pill(true);};",
  "bar.appendChild(title);bar.appendChild(x);win.appendChild(bar);win._title=title;",
  "canvas=document.createElement('canvas');canvas.width=1280;canvas.height=800;canvas.tabIndex=0;canvas.style.cssText='display:block;width:100%;height:auto;outline:none;background:#fff';",
  "ctx=canvas.getContext('2d');win.appendChild(canvas);",
  "if(dock){bar.remove();win.style.cssText='';canvas.style.width='auto';canvas.style.maxWidth='100%';canvas.style.maxHeight='var(--wk-screen,45dvh)';canvas.style.margin='0 auto';dock.appendChild(win);}else document.body.appendChild(win);",
  "var drag=null;if(!dock)bar.onmousedown=function(e){var r=win.getBoundingClientRect();drag={dx:e.clientX-r.left,dy:e.clientY-r.top};e.preventDefault();};",
  "window.addEventListener('mousemove',function(e){if(!drag)return;win.style.left=(e.clientX-drag.dx)+'px';win.style.top=(e.clientY-drag.dy)+'px';win.style.right='auto';win.style.bottom='auto';});",
  "window.addEventListener('mouseup',function(){drag=null;});",
  "canvas.addEventListener('mousemove',function(e){var p=pt(e);post({tab:cur,kind:'move',x:p.x,y:p.y});});",
  "canvas.addEventListener('mousedown',function(e){canvas.focus();var p=pt(e);post({tab:cur,kind:'down',x:p.x,y:p.y,button:btn(e)});e.preventDefault();});",
  "canvas.addEventListener('mouseup',function(e){var p=pt(e);post({tab:cur,kind:'up',x:p.x,y:p.y,button:btn(e)});});",
  "canvas.addEventListener('contextmenu',function(e){e.preventDefault();});",
  "canvas.addEventListener('wheel',function(e){var p=pt(e);post({tab:cur,kind:'wheel',x:p.x,y:p.y,dx:e.deltaX,dy:e.deltaY});e.preventDefault();},{passive:false});",
  "canvas.addEventListener('keydown',function(e){if(e.metaKey||e.ctrlKey)return;if(e.key.length===1){post({tab:cur,kind:'text',text:e.key});}else{post({tab:cur,kind:'key',key:e.key});}e.preventDefault();});",
  "}",
  "var pl=null;function pill(on){if(!on){if(pl){pl.remove();pl=null;}return;}if(pl)return;pl=document.createElement('button');pl.textContent='browser';pl.style.cssText='position:fixed;right:calc(var(--wk-w,0px) + 1rem);bottom:6.5rem;z-index:50;padding:.3rem .7rem;border-radius:1rem;cursor:pointer';pl.onclick=function(){closed={};opened=true;pill(false);poll();};document.body.appendChild(pl);}",
  "function hide(){if(es){es.close();es=null;}if(win){win.remove();win=null;}}",
  "function show(t){",
  "if(cur===t.id&&win)return;hide();cur=t.id;build();win._title.textContent=t.url;",
  "var img=new Image();img.onload=function(){ctx.drawImage(img,0,0,canvas.width,canvas.height);};",
  "es=new EventSource('/api/browser/stream?tab='+encodeURIComponent(t.id));",
  "es.onmessage=function(m){var f=JSON.parse(m.data);size={w:f.width,h:f.height};if(canvas.width!==f.width||canvas.height!==f.height){canvas.width=f.width;canvas.height=f.height;}img.src='data:image/jpeg;base64,'+f.data;};",
  "}",
  // A thread's tabs show only while that thread is on screen; tabs no thread owns show everywhere.
  "function here(){var p=location.pathname.split('/threads/');return p.length>1?p[1].split('/')[0]:null;}",
  // The tab list arrives from the app's live stream (a rhobot:tabs event); poll() redraws from the last list it gave.
  "var all=[];window.addEventListener('rhobot:tabs',function(e){all=e.detail||[];poll();});",
  "window.addEventListener('rhobot:work',function(){setTimeout(poll,0);});",
  "function poll(){var h=document.getElementById('work-browser'),of=h?h.dataset.thread:'';",
  "var mine=of?all.filter(function(x){return x.owner===of;}):[];",
  "if(mine.length){var m=mine[mine.length-1];if(dock!==h){hide();cur=null;dock=h;}pill(false);show(m);win._title.textContent=m.url;return;}",
  "if(dock){hide();cur=null;dock=null;}",
  "var th=here();var tabs=all.filter(function(x){return !x.owner||x.owner===th;});",
  "var t=tabs.filter(function(x){return !closed[x.id];}).pop();",
  "if(!t||(narrow&&!opened)){hide();cur=null;pill(tabs.length>0);return;}pill(false);",
  "if(win)win._title.textContent=t.url;show(t);",
  "}",
  // The SPA moves with pushState, which fires no event: wrap it so switching threads hides or shows the window at once.
  "var ps=history.pushState;history.pushState=function(){var r=ps.apply(this,arguments);setTimeout(poll,0);return r;};window.addEventListener('popstate',function(){setTimeout(poll,0);});",
  "})();",
].join("\n");

const STYLE = `body{font:15px/1.5 system-ui,sans-serif;margin:0;height:100dvh;display:grid;grid-template-columns:16rem minmax(0,1fr);grid-template-rows:minmax(0,1fr);overflow:hidden}nav{overflow:auto;padding:.75rem;border-right:1px solid #ddd}nav ul{list-style:none;margin:0;padding:0}nav li{display:flex;align-items:center;gap:.25rem}nav li a{flex:1;min-width:0}nav li button{flex:none;border:0;background:none;color:inherit;opacity:.45;cursor:pointer;font-size:1rem;padding:.1rem .4rem;border-radius:.4rem}nav li button:hover{opacity:1;background:#fee2e2}nav li a,nav a.current{display:block;padding:.25rem .5rem;border-radius:.4rem;text-decoration:none;word-break:break-all}nav a.current{background:#dbeafe;font-weight:600}nav .twig{flex:none;color:#999;font-size:12px}nav a.ended{opacity:.55}nav details{margin-top:.75rem}nav summary{cursor:pointer;color:#666}.busy{color:#16a34a;font-size:10px}.badge{display:inline-block;min-width:1.2em;padding:0 .35em;border-radius:1em;background:#dc2626;color:#fff;font-size:12px;text-align:center}.chat{display:flex;flex-direction:column;min-width:0;min-height:0}header{flex:none;display:flex;flex-wrap:wrap;gap:.25rem 1rem;align-items:baseline;padding:0 1rem;border-bottom:1px solid #ddd}header .agent{font-size:13px}.agent-pick{display:block;margin-bottom:.4rem;font-size:13px}h1{font-size:1.2rem;margin:.5rem 0}h2{font-size:1.05rem}main{flex:1;min-height:0;overflow:auto;padding:0 1rem 1rem}table{border-collapse:collapse;width:100%}td,th{border:1px solid #ccc;padding:.25rem .5rem;text-align:left;vertical-align:top;word-break:break-all}#log{flex:1;min-height:0;overflow:auto;padding:0 1rem}#reqs{flex:none;max-height:30%;overflow:auto;padding:0 1rem}#reqs .item pre{font-size:12px;max-height:12rem;overflow:auto}#reqs .item .q{overflow-wrap:anywhere;margin:.25rem 0;font-size:14px}#reqs .item summary.q{cursor:pointer}#reqs .item p{display:flex;flex-wrap:wrap;gap:.35rem;margin:.35rem 0}#reqs .item input{flex:1 1 12rem;min-width:0}.item{border:1px solid #ccc;padding:.25rem .75rem;margin:.5rem 0;border-radius:.5rem}.msg{margin:.75rem 0;max-width:85%;padding:.5rem .75rem;border-radius:.75rem;background:#f1f1f1}.msg.in{margin-left:auto;background:#dbeafe}.meta{font-size:12px;color:#666}.msg.pending{opacity:.6}.msg.pending.failed{opacity:1;box-shadow:inset 0 0 0 1px #dc2626}.msg.failed .meta{color:#dc2626}::highlight(hl-code){background-color:rgba(127,127,127,.22)}::highlight(hl-heading){color:#7c3aed}::highlight(hl-strong){color:#c2410c}::highlight(hl-link){color:#2563eb;text-decoration:underline}::highlight(hl-repo){color:#15803d;background-color:rgba(22,163,74,.14)}.hl-wrap{flex:1;min-width:0;display:flex;position:relative}.hl-wrap>textarea.hl-front{flex:1;min-width:0;position:relative;z-index:1;background:transparent;color:transparent;caret-color:FieldText}.hl-front::placeholder{color:GrayText}.hl-back{position:absolute;top:0;left:0;overflow:hidden;white-space:pre-wrap;overflow-wrap:break-word;pointer-events:none;border-style:solid;border-color:transparent;background:Field;color:FieldText}.hl-back .hl-code{background:rgba(127,127,127,.22)}.hl-back .hl-heading{color:#7c3aed}.hl-back .hl-strong{color:#c2410c}.hl-back .hl-link{color:#2563eb;text-decoration:underline}.hl-back .hl-repo{color:#15803d;background:rgba(22,163,74,.14)}@media (prefers-color-scheme:dark){.hl-back{background:#222;color:#eee}.hl-wrap>textarea.hl-front{background:transparent;caret-color:#eee}}.mention{color:#15803d;background:rgba(22,163,74,.14);border-radius:.3rem;padding:0 .15rem;font-weight:500;text-decoration:none}a.mention:hover{text-decoration:underline}#mention-pop{position:fixed;z-index:20;min-width:14rem;max-height:16rem;overflow:auto;padding:.25rem;background:#fff;border:1px solid #ccc;border-radius:.5rem;box-shadow:0 4px 12px rgba(0,0,0,.15);font-size:14px}#mention-pop[hidden]{display:none}#mention-pop div{padding:.2rem .5rem;border-radius:.3rem;cursor:pointer;white-space:nowrap}#mention-pop div.on,#mention-pop div:hover{background:#dbeafe}@media (prefers-color-scheme:dark){.mention{color:#4ade80;background:rgba(74,222,128,.15)}#mention-pop{background:#1e1e1e;border-color:#444}#mention-pop div.on,#mention-pop div:hover{background:#1e3a5f}}.text{white-space:pre-wrap;word-break:break-word}pre{white-space:pre-wrap;word-break:break-all;font-size:12px;margin:.25rem 0}details{font-size:13px;margin-top:.25rem}form{flex:none;border-top:1px solid #ddd;padding:.75rem}form>div{display:flex;gap:.5rem}textarea{flex:1;font:inherit;min-height:3rem;resize:vertical}.surface{margin:.75rem 0;max-width:85%;padding:.5rem .75rem;border:1px solid #ccc;border-radius:.75rem;background:#fafafa;overflow-wrap:anywhere}.surface p,.surface h1,.surface h2,.surface h3,.surface h4,.surface h5{margin:.25rem 0}.surface h1{font-size:1.3rem}.surface h2{font-size:1.15rem}.surface h3,.surface h4,.surface h5{font-size:1rem}.ui-caption{font-size:12px;color:#777}.ui-row,.ui-column{display:flex;gap:.5rem}.ui-row{flex-direction:row;flex-wrap:wrap;align-items:center}.ui-column{flex-direction:column}.ui-list{overflow:auto}.ui-card{border:1px solid #ccc;border-radius:.5rem;padding:.5rem;background:#fff}.ui-field{display:flex;flex-direction:column;gap:.15rem}.ui-label{font-size:12px;color:#666}.ui-check{display:flex;gap:.4rem;align-items:center}.ui-choices{display:flex;flex-direction:column;gap:.15rem}.ui-sliderrow{display:flex;gap:.5rem;align-items:center}.ui-chart{position:relative;width:100%;min-width:16rem}.ui-chart svg{display:block;width:100%;height:auto;overflow:visible}.ui-chart-title{font-weight:600;margin:.25rem 0}.ui-chart-tick{font-size:11px;fill:currentColor;opacity:.6}.ui-chart-grid{stroke:currentColor;stroke-opacity:.12}.ui-chart-zero{stroke:currentColor;stroke-opacity:.4}.ui-chart-guide{stroke:currentColor;stroke-opacity:.35;stroke-dasharray:3 3}.ui-chart-cross{fill:none;stroke:currentColor;stroke-width:2}.ui-chart-crosslabel{font-size:11px;font-weight:600;fill:currentColor}.ui-chart-tip{position:absolute;top:1.5rem;transform:translateX(-50%);pointer-events:none;background:#fff;border:1px solid #bbb;border-radius:.4rem;padding:.25rem .5rem;font-size:12px;white-space:nowrap;box-shadow:0 2px 8px rgba(0,0,0,.15)}.ui-chart-tip[hidden]{display:none}.ui-chart-tiphead{font-weight:600}.ui-chart-legend{display:flex;flex-wrap:wrap;gap:.25rem .75rem;font-size:12px;opacity:.85}.ui-chart-sw{display:inline-block;width:.65rem;height:.65rem;border-radius:2px;margin-right:.3rem;vertical-align:middle}@media (prefers-color-scheme:dark){.ui-chart-tip{background:#1e1e1e;border-color:#555}}.ui-image{max-width:100%;border-radius:.4rem}.ui-icon{font-size:1.1em}.ui-text{white-space:pre-line}.ui-divider{align-self:stretch;margin:.5rem 0;border:0;border-top:1px solid currentColor;opacity:.2}.ui-vdivider{align-self:stretch;border-left:1px solid #ccc}.ui-button{font:inherit;padding:.25rem .75rem;border:1px solid #bbb;border-radius:.4rem;background:#f4f4f4;cursor:pointer}.ui-button.primary{background:#2563eb;color:#fff;border-color:#2563eb}.ui-button.borderless{border-color:transparent;background:none}.ui-button>.ui-text{margin:0}.ui-tabbar{display:flex;gap:.25rem;border-bottom:1px solid #ccc;margin-bottom:.4rem}.ui-tab{font:inherit;border:0;background:none;padding:.25rem .6rem;cursor:pointer;border-radius:.4rem .4rem 0 0}.ui-tab.on{background:#dbeafe;font-weight:600}.ui-overlay{position:fixed;inset:0;background:rgba(0,0,0,.4);display:flex;align-items:center;justify-content:center;z-index:10}.ui-dialog{background:#fff;color:inherit;border:1px solid #ccc;border-radius:.6rem;padding:.75rem;max-width:90vw;max-height:80vh;overflow:auto}.ui-unknown{font-size:12px;color:#888;font-style:italic}.surface input,.surface textarea{font:inherit;max-width:100%;box-sizing:border-box}.git-commits td{word-break:normal}.git-commits tr.on td{background:rgba(37,99,235,.12)}.git-commits button.sha{font:12px ui-monospace,monospace;border:0;background:none;color:#2563eb;cursor:pointer;padding:0;text-decoration:underline}.git-actions{display:flex;flex-wrap:wrap;gap:.5rem;align-items:center;margin:.5rem 0}.git-safety ul{list-style:none;padding:0;margin:.25rem 0 .5rem}.git-safety li{margin:.2rem 0}.git-out{max-height:16rem;overflow:auto;border:1px solid #ccc;border-radius:.4rem;padding:.25rem .5rem}.git-out.bad{border-color:#dc2626}.diff{font:12px/1.4 ui-monospace,monospace;white-space:pre;word-break:normal;overflow:auto;max-height:36rem;border:1px solid #ccc;border-radius:.4rem;padding:.25rem .5rem;margin:.25rem 0}.diff .add{color:#15803d;background:rgba(22,163,74,.1)}.diff .del{color:#b91c1c;background:rgba(220,38,38,.1)}.diff .hunk{color:#7c3aed}.diff .file{font-weight:600}@media (prefers-color-scheme:dark){.diff .add{color:#4ade80}.diff .del{color:#f87171}.diff .hunk{color:#c4b5fd}.git-commits button.sha{color:#8ab4f8}.diff,.git-out{border-color:#444}}@media (max-width:640px){body{grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(0,1fr)}nav{max-height:25dvh;border-right:0;border-bottom:1px solid #ddd}}@media (prefers-color-scheme:dark){body,form{background:#161616;color:#eee}.msg{background:#2a2a2a}.msg.in,nav a.current{background:#1e3a5f}.meta{color:#aaa}form,nav,header{border-color:#333}.item,td,th{border-color:#444}textarea{background:#222;color:#eee}a{color:#8ab4f8}.surface{background:#222;border-color:#444}.ui-card,.ui-dialog{background:#1e1e1e;border-color:#444}.surface input,.surface textarea{background:#222;color:#eee;border-color:#555}.ui-button{background:#2a2a2a;color:#eee;border-color:#555}.ui-button.primary{background:#2563eb;color:#fff;border-color:#2563eb}.ui-tab.on{background:#1e3a5f}}`;
/**
 * The design layer over the base rules above: one set of tokens (color, radius, shadow) for light and dark, and styled
 * controls (buttons, fields, tables, sidebar, bubbles) instead of the browser defaults. Later rules win, so it only restyles.
 */
/**
 * The look: a Y2K desktop, a starry sky with the canvas character's colours on it (magenta hair, gold sun). Gloss and ink outlines go on chrome only
 * (window heads, dock, picked items, primary buttons); what is read stays flat. --accent is for text and marks, --go fills
 * the primary button, --pick the chosen item, --c-* the head of each kind of window (always under --bar-text).
 */
const THEME = `:root{--bg:#f3f7ff;--surface:#fff;--sunken:#e6eefb;--border:#c3d0ea;--border-strong:#8fa3cf;--text:#1a2540;--muted:#53607f;--accent:#a01f80;--accent-soft:#fbdcf1;--accent-text:#fff;--danger:#cf1f3a;--ok:#12803c;--hover:#5b7fd024;--press:#5b7fd040;--radius:.6rem;--radius-sm:.4rem;--shadow:0 1px 2px #24386e1f;--ink:#24386e;--drop:#24386e59;--side:linear-gradient(#eef4ff,#cfdefc);--desk:linear-gradient(#5fb8f5,#a9dcfb 55%,#d9d2ff);--grid:#ffffff4d;--mine:#d3efff;--pick:#ffd84f;--go:#f08ad0;--bar-text:#1a2540;--c-chat:#f293d3;--c-app:#ffd23f;--gloss:linear-gradient(#ffffffd0,#ffffff59 47%,#ffffff00 50%,#ffffff4d);--dock:var(--gloss),var(--sunken);color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--bg:#141a30;--surface:#1a2140;--sunken:#252e54;--border:#3a4775;--border-strong:#6175b3;--text:#eef2ff;--muted:#adb9de;--accent:#ff9bdc;--accent-soft:#4d2450;--accent-text:#2e0424;--danger:#ff7b8a;--ok:#4fd07f;--hover:#9db4ff24;--press:#9db4ff40;--shadow:0 1px 2px #0006;--ink:#080d20;--drop:#080d2099;--side:linear-gradient(#232c55,#141a34);--desk:linear-gradient(#141c52,#3a3a94 60%,#7a4c9e);--grid:#ffffff1c;--mine:#234579;--gloss:linear-gradient(#ffffff8c,#ffffff2e 47%,#ffffff00 50%,#ffffff2b);--dock:linear-gradient(#ffffff2e,#ffffff14 47%,#ffffff00 50%,#ffffff14),var(--sunken)}}
*{scrollbar-color:var(--border-strong) transparent}input:is([type=radio],[type=checkbox]){accent-color:var(--accent)}
body,form{background:var(--bg);color:var(--text)}
.panel-card{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);box-shadow:var(--shadow);padding:1rem 1.25rem;margin:0 0 1rem}
.panel-card>h2{margin:0 0 .75rem;font-size:1.05rem}.news{max-width:46rem;line-height:1.6}.news summary{cursor:pointer}.news-body h3{color:var(--text);font-size:.95rem;margin:1.25rem 0 .4rem}.news-body ul,.news-body ol{padding-left:1.25rem;margin:.3rem 0}.news-body li{margin:.2rem 0}.news-body blockquote{margin:.5rem 0;padding-left:.7rem;border-left:3px solid var(--border-strong);color:var(--muted)}.news-body a{color:var(--accent)}.news-body pre{overflow-x:auto;line-height:1.35}.flow{margin:.6rem 0;padding:.6rem .7rem;border:1px solid var(--border);border-radius:8px;display:flex;flex-direction:column;gap:.45rem;overflow-x:auto}.flow-row{display:flex;align-items:center;gap:.35rem;flex-wrap:wrap}.flow-cap{font-size:.8rem;color:var(--muted)}.flow-node{padding:.2rem .55rem;border:1px solid var(--border-strong);border-radius:6px;font-size:.85rem;line-height:1.35}.flow-arrow{display:inline-flex;flex-direction:column;align-items:center;color:var(--muted);font-size:.9rem;line-height:1}.flow-arrow small{font-size:.7rem}.panel-card h3{font-size:.9rem;color:var(--muted);margin:1rem 0 .5rem}
.empty{color:var(--muted);padding:.25rem 0;margin:0}
.scroll-x{overflow-x:auto}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(9rem,1fr));gap:.6rem}
.tile{padding:.1rem 0}.tile-label{font-size:12.5px;color:var(--muted);margin-bottom:.15rem}
.pill{display:inline-block;font-size:12px;padding:.05rem .5rem;border-radius:999px;background:var(--sunken);border:1px solid var(--border)}
.sched{display:flex;flex-direction:column}
.sched-group+.sched-group{margin-top:1rem}
.sched-group-h{margin:0 0 .2rem;padding:0 .25rem;font-size:12px;font-weight:600;color:var(--muted);letter-spacing:.02em}.sched-row{display:flex;align-items:center;gap:.75rem;padding:.6rem .25rem;border-top:1px solid var(--border)}.sched-row:first-child{border-top:0}.sched-main{flex:1;min-width:0}.sched-title{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.sched-sub{color:var(--muted);font-size:13px;margin-top:.1rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.sched-runs{display:flex;gap:3px;flex:none}.sched-runs i{width:8px;height:16px;border-radius:2px;background:var(--border)}.sched-runs i.ok{background:var(--ok)}.sched-runs i.bad{background:var(--danger)}.sched-runs i.manual{opacity:.55}.sched-next{flex:none;min-width:6.5rem;text-align:right;font-variant-numeric:tabular-nums}.sched-next b{display:block;font-weight:600}.sched-next span{color:var(--muted);font-size:12px}.sched-row.soon .sched-next b{color:var(--accent)}.sched-row.paused{opacity:.6}@media (max-width:600px){.sched-runs{display:none}}
.sv-head{display:flex;align-items:center;justify-content:space-between;gap:.5rem;margin-bottom:.6rem}.sv-head h2{margin:0}
.sv-tabs{display:inline-flex;gap:2px;padding:2px;background:var(--sunken);border:1px solid var(--border);border-radius:8px}.sv-tabs button{border:0;background:none;box-shadow:none;padding:.2rem .75rem;border-radius:6px;font-size:13px;color:var(--muted);cursor:pointer}.sv-tabs button:hover{color:var(--text)}
.sv-tabs button[aria-pressed=true]{background:var(--bg);color:var(--text);box-shadow:0 1px 2px rgb(0 0 0/.15)}
.cal-range{font-size:13px;color:var(--muted);margin-bottom:.4rem}
.cal-week,.cal-month{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));border:1px solid var(--border);border-radius:10px;overflow:hidden}.cal-week{grid-template-columns:3rem repeat(7,minmax(0,1fr))}
.cal-week>div,.cal-month>div{min-width:0;padding:.3rem;border-left:1px solid var(--border);border-top:1px solid var(--border)}
.cal-corner,.cal-dh,.cal-wd{border-top:0!important}.cal-corner,.cal-hr,.cal-month>div:nth-child(7n+1){border-left:0!important}
.cal-dh{text-align:center;font-size:12px;color:var(--muted)}.cal-dh b{display:block;font-size:16px;font-weight:600;color:var(--text)}.cal-dh.today b{color:var(--accent)}
.cal-hr{font-size:11px;color:var(--muted);text-align:right;font-variant-numeric:tabular-nums}
.cal-cell,.cal-day{display:flex;flex-direction:column;gap:2px}.cal-cell.today,.cal-day.today{background:color-mix(in srgb,var(--accent) 6%,transparent)}
.cal-wd{text-align:center;font-size:12px;color:var(--muted)}.cal-day{min-height:5.5rem}.cal-day.out{background:var(--sunken)}.cal-day.out .cal-dn{opacity:.45}
.cal-dn{align-self:flex-start;font-size:12px;font-weight:600;min-width:1.5em;line-height:1.5em;text-align:center;border-radius:999px}.cal-day.today .cal-dn{background:var(--accent);color:var(--accent-text)}
.cal-ev{display:block;font-size:12px;line-height:1.35;padding:1px 5px;border-radius:4px;background:hsl(var(--h) 70% 50%/.15);border-left:3px solid hsl(var(--h) 65% 50%);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.cal-ev b{font-weight:600;font-variant-numeric:tabular-nums}.cal-ev.past{opacity:.45}.cal-more{font-size:11px;color:var(--muted);padding-left:5px}
@media (max-width:600px){.cal-ev{font-size:10.5px;padding:1px 3px}.cal-month .cal-ev span{display:none}.cal-week{grid-template-columns:2.2rem repeat(7,minmax(0,1fr))}.cal-week>div,.cal-month>div{padding:.15rem}}
.pill.ok{background:color-mix(in srgb,var(--ok) 14%,transparent);border-color:transparent;color:var(--ok)}.pill.bad{background:color-mix(in srgb,var(--danger) 14%,transparent);border-color:transparent;color:var(--danger)}.pill.wait{background:var(--accent-soft);border-color:transparent;color:var(--accent)}
.gg{overflow-x:auto;margin:.25rem 0 .5rem;padding-bottom:.25rem}.gg-in{position:relative}.gg svg{position:absolute;inset:0;pointer-events:none;overflow:visible}
main .gg-c{position:absolute;top:0;bottom:0;padding:0 0 .15rem;border:0;border-radius:6px;background:none;box-shadow:none;display:flex;align-items:flex-end;justify-content:center;font:11px ui-monospace,monospace;color:var(--muted)}main .gg-c:hover{background:var(--sunken);color:var(--text)}main .gg-c[aria-pressed=true]{background:var(--accent-soft);color:var(--text)}main .gg-c:focus-visible{outline:2px solid var(--accent);outline-offset:-2px}
.gg-tag{position:absolute;transform:translateX(-50%);box-sizing:border-box;height:19px;line-height:17px;text-align:center;white-space:nowrap;font-size:11.5px;border-radius:4px;border:1px solid var(--border-strong);background:var(--surface);color:var(--text);pointer-events:none}.gg-tag.ok{border-color:var(--ok);color:var(--ok)}.gg-tag.bad{border-color:var(--danger);color:var(--danger)}.gg-tag.wait{border-color:var(--accent);color:var(--accent)}
.gg-info{display:flex;flex-wrap:wrap;align-items:baseline;gap:.25rem .6rem;min-height:2rem}.gg-info b{font-weight:600;overflow-wrap:anywhere}
main h2:first-child,.panel-card>h2{margin-top:0}
#side .tt{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%}#side .tt.sub{font-size:.85em;color:var(--muted,inherit);opacity:.75}#side a.current .tt.sub{color:inherit}#side .tt .marks{float:right;margin-left:.4em;display:inline-flex;gap:.3em;align-items:center;height:1lh}#side .tt .marks .dot{display:block;width:.5em;height:.5em;border-radius:50%;background:var(--ok)}
.watch-list{list-style:none;margin:0;padding:0;columns:16rem;column-gap:1.5rem;font-size:13px}.watch-list li{break-inside:avoid;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:.1rem 0}.watch-list li.err a{color:var(--err,#c33)}.watch-list li.err::before{content:"⚠ "}.watch-list .meta{font-size:11.5px;color:var(--muted)}.watch-group{font-size:12.5px;margin:.75rem 0 .25rem;color:var(--muted)}
#side .side-section{margin:.75rem .5rem .25rem;font-size:11.5px;font-weight:600;letter-spacing:.02em;color:var(--muted)}
.todo-board{min-width:0;min-height:0;overflow:auto;padding:1rem 1.25rem}.todo-board .columns{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:1rem;align-items:start}.todo-board .column{border:1px solid var(--border);border-radius:8px;padding:.5rem .75rem}.todo-board .column h2{font-size:14px;margin:.25rem 0 .5rem}.todo-board .someday{opacity:.8}.todo-board .todos>.meta{margin:.25rem 0}.todo-board .todo{padding:.45rem .25rem;border-bottom:1px solid var(--border);font-size:13.5px}.todo-board .todo>a.meta{display:block;font-size:11.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.todo-board .todo .item{margin:0;padding:0;border:0;background:none;box-shadow:none}.todo-board .todo .item p{margin:.25rem 0 0;display:flex;flex-wrap:wrap;gap:.25rem}.todo-board .todo .item input:not([type=radio]){width:100%}.todo-board .todo .q{overflow-wrap:anywhere}
#side .fold{background:none;border:0;padding:.15rem .25rem;font:inherit;font-size:12.5px;color:var(--muted);opacity:1;cursor:pointer}#side .fold:hover{color:var(--text)}
body{font:14.5px/1.55 ui-sans-serif,system-ui,-apple-system,"Apple SD Gothic Neo","Pretendard",sans-serif;-webkit-font-smoothing:antialiased}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
code{font:12.5px ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--sunken);padding:.05rem .3rem;border-radius:.3rem}
pre{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--sunken);padding:.5rem .65rem;border-radius:var(--radius-sm)}
.meta,.ui-caption,.ui-label,nav summary{color:var(--muted)}
nav{background:var(--side);border-right:2px solid var(--ink);padding:.75rem .6rem}
nav li a,nav a.current{color:var(--text);font-size:13.5px;padding:.35rem .55rem}nav li a:hover{background:var(--hover);text-decoration:none}
nav li a.current,nav li a.current:hover{background:var(--gloss),var(--pick);color:var(--bar-text);box-shadow:0 0 0 1px var(--ink)}
nav li.meta{padding:.6rem .55rem .2rem;font-size:12px}
nav li button:hover{background:color-mix(in srgb,var(--danger) 15%,transparent);color:var(--danger)}
header{background:var(--surface);border-color:var(--border);padding:.15rem 1.25rem;min-height:3rem;align-items:center}header .agent{color:var(--muted)}
h1{font-size:1.05rem;font-weight:600}
#log{padding:.5rem 1.25rem}
.shot{display:block;max-width:100%;margin-top:.4rem;border-radius:var(--radius-sm);border:1px solid var(--border)}.msg img.shot,.surface img.ui-image{cursor:zoom-in}
.surface .ui-grid .ui-button .ui-row{flex-wrap:nowrap;text-align:left}.surface .ui-grid .ui-button .ui-column{gap:0;min-width:0}.surface .ui-grid .ui-button .ui-text{margin:0;overflow-wrap:anywhere}.surface .ui-grid .ui-button img.ui-image{flex:none;width:2.5rem;height:2.5rem;object-fit:cover;cursor:pointer}
dialog.zoom{padding:0;border:0;background:none;max-width:100vw;max-height:100vh;width:100vw;height:100vh;overflow:hidden;place-items:center;cursor:zoom-out}dialog.zoom[open]{display:grid}dialog.zoom::backdrop{background:rgb(0 0 0/.8)}dialog.zoom img{max-width:96vw;max-height:96vh;border-radius:var(--radius-sm);cursor:zoom-in;touch-action:none;user-select:none;transform-origin:center;transition:transform .12s ease-out}dialog.zoom.zoomed img{cursor:grab}dialog.zoom.zoomed img:active{cursor:grabbing;transition:none}
.msg{background:var(--surface);border:1px solid var(--border);box-shadow:var(--shadow);border-radius:1rem;border-bottom-left-radius:.3rem;padding:.55rem .85rem}
.surface,.ui-card,.ui-dialog,.item{background:var(--surface);border:1px solid var(--border);box-shadow:var(--shadow);border-radius:var(--radius)}
.msg.reacted{position:relative;margin-bottom:.75rem}.reacts{position:absolute;bottom:-.8rem;left:.7rem;display:flex;gap:3px}.msg.in .reacts{left:auto;right:.7rem}.reacts span{background:var(--surface);border:1px solid var(--border);border-radius:999px;padding:.05rem .4rem;font-size:13px;line-height:1.3;box-shadow:var(--shadow)}
.ui-tone-add{color:#1a7f37!important}.ui-tone-change{color:#9a6700!important}.ui-tone-remove{color:#cf222e!important}
@media (prefers-color-scheme:dark){.ui-tone-add{color:#3fb950!important}.ui-tone-change{color:#d29922!important}.ui-tone-remove{color:#f85149!important}}
.ui-card{background:var(--sunken);box-shadow:none}
button,.ui-button{font:inherit;font-size:13.5px;padding:.35rem .8rem;border:1px solid var(--border-strong);border-radius:999px;background:linear-gradient(var(--surface) 48%,var(--sunken) 52%);color:var(--text);cursor:pointer;transition:border-color .12s}
button:hover,.ui-button:hover{background:var(--sunken)}button:disabled{opacity:.5;cursor:default}
form button,.ui-button.primary{background:var(--gloss),var(--go);border-color:var(--ink);color:var(--bar-text);font-weight:700}form button:hover,.ui-button.primary:hover{filter:brightness(1.08);background:var(--gloss),var(--go)}
nav li button,.ui-button.borderless,.ui-tab{border:0;background:none}
input,select,textarea,.surface input,.surface textarea{font:inherit;color:var(--text);background:var(--surface);border:1px solid var(--border-strong);border-radius:var(--radius-sm);padding:.4rem .6rem}
input:focus,select:focus,textarea:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--accent) 25%,transparent)}
form{border-color:var(--border);padding:.75rem 1.25rem 1rem}form>div{align-items:flex-end}form textarea{border-radius:var(--radius);padding:.6rem .8rem;resize:none;max-height:40dvh}table{border:1px solid var(--border);border-radius:var(--radius);border-collapse:separate;border-spacing:0;overflow:hidden;background:var(--surface);font-size:13.5px}
td,th{border:0;border-bottom:1px solid var(--border);padding:.45rem .7rem;word-break:normal;overflow-wrap:break-word}th{white-space:nowrap}nav li a{word-break:normal;overflow-wrap:anywhere}tr:last-child td{border-bottom:0}th{background:var(--sunken);font-weight:600;font-size:12.5px;color:var(--muted)}
main{padding:.5rem 1.25rem 1.5rem}main h2{margin:1.5rem 0 .5rem}
.ui-tabbar{border-color:var(--border)}.ui-tab{border-radius:var(--radius) var(--radius) 0 0}.ui-tab.on{background:var(--gloss),var(--pick);color:var(--bar-text);box-shadow:inset 0 0 0 1px var(--ink)}
.badge{background:var(--danger);color:var(--surface)}.busy{color:var(--ok);font-size:.7em;vertical-align:middle}
.msg .text code{font-family:ui-monospace,monospace;font-size:.9em;background:var(--sunken);padding:.05rem .3rem;border-radius:4px}.msg .text pre{background:var(--sunken);padding:.5rem .7rem;border-radius:var(--radius-sm);overflow-x:auto;white-space:pre}.msg .text pre code{background:none;padding:0}
.msg .text blockquote{margin:.3rem 0;padding-left:.7rem;border-left:3px solid var(--border-strong);color:var(--muted)}.msg .text a{color:var(--accent)}.msg .text a.quote-link{display:inline-block;max-width:100%;padding:0 .4rem;border-left:3px solid var(--border-strong);color:var(--text);text-decoration:none}.msg .text a.quote-link b{color:var(--accent)}.spoiler{background:var(--text);color:transparent;border-radius:3px;cursor:pointer}.spoiler:hover{background:transparent;color:inherit}
#mention-pop{background:var(--surface);border-color:var(--border);box-shadow:0 8px 24px rgba(0,0,0,.12)}#mention-pop div.on,#mention-pop div:hover{background:var(--accent-soft)}
nav li>details{flex:1;min-width:0;margin-top:.35rem}
nav details>summary{font-size:11.5px;letter-spacing:.03em;padding:.3rem .55rem;border-radius:var(--radius-sm);user-select:none}nav details>summary:hover{background:var(--sunken)}nav details>summary .meta{display:inline-block;min-width:1.3em;padding:0 .4em;border-radius:1em;background:var(--sunken);text-align:center;font-size:11px}
.tooltip{position:fixed;top:0;left:0;z-index:1000;pointer-events:none;padding:.2rem .5rem;border-radius:var(--radius-sm);background:var(--text);color:var(--surface);font-size:12px;line-height:1.4;white-space:nowrap;box-shadow:0 2px 8px rgb(0 0 0/.15)}#side{display:flex;flex-direction:column}#side .side-foot{margin-top:auto;position:sticky;bottom:-.75rem;display:flex;gap:.25rem;margin-inline:-.6rem;padding:.5rem .6rem .25rem;background:var(--sunken);border-top:1px solid var(--border-strong)}#side .side-foot a.icon{display:inline-flex;align-items:center;justify-content:center;width:2rem;height:2rem;padding:0;border-radius:var(--radius-sm);color:var(--muted)}#side .side-foot a.icon:hover{background:var(--sunken);color:var(--text)}#side .side-foot a.icon.current{background:var(--gloss),var(--pick);color:var(--bar-text);box-shadow:0 0 0 1px var(--ink)}#side .pages{margin:0 0 .6rem;padding-bottom:.6rem;border-bottom:1px solid var(--border)}#side .pages .debug{color:var(--muted);font-size:12.5px}#side .pages span.debug{padding:.35rem .55rem;display:block}
@media (max-width:640px){#side .pages{display:flex;flex-wrap:wrap;gap:.15rem}#side .pages li a{flex:none;padding:.2rem .5rem;font-size:13px}}
.msg{box-shadow:none;max-width:min(85%,46rem)}.msg>.meta{font-size:11px;margin-top:.15rem;text-align:right;opacity:.75}
.sys{margin:.3rem 0;font-size:12px;color:var(--muted);text-align:center}.sys .pill{max-width:100%;box-sizing:border-box;padding:.1rem .7rem;border:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;vertical-align:top}.sys .hint{color:var(--text)}.sys code{font-size:11px}
.sys.ok .pill{color:var(--ok)}.sys.bad .pill{color:var(--danger)}.sys.warn .pill{color:#b7791f}
.sys details{margin:0;font-size:inherit}.sys summary{cursor:pointer;list-style:none}.sys summary::-webkit-details-marker{display:none}.sys summary:hover .pill{color:var(--text)}
.sysbody{margin:.35rem 0 .75rem;padding:.6rem .85rem;text-align:left;color:var(--text);background:var(--surface);border:1px solid var(--border);border-radius:var(--radius)}.sysbody pre{max-height:16rem;overflow:auto;font-size:11px}.sysbody ul{margin:.3rem 0;padding-left:1.2rem}
.spin{display:inline-block;width:.75em;height:.75em;margin-right:.4em;vertical-align:-.05em;border:2px solid currentColor;border-right-color:transparent;border-radius:50%;animation:spin .8s linear infinite}@keyframes spin{to{transform:rotate(1turn)}}
.log-wrap{position:relative;flex:1;min-height:0;display:flex;flex-direction:column}
.to-end{position:absolute;left:50%;bottom:.75rem;transform:translateX(-50%);width:2.25rem;height:2.25rem;padding:0;border-radius:50%;box-shadow:0 2px 8px rgb(0 0 0/.18)}
.fields{display:grid;grid-template-columns:minmax(max-content,5rem) minmax(0,1fr);gap:.2rem .75rem;margin:.35rem 0;font-size:12px}.fields dt{color:var(--muted)}.fields dd{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}
.run{margin:.25rem 0 .5rem;font-size:13px}.run summary{list-style:none;cursor:pointer}.run summary::-webkit-details-marker{display:none}
.run>summary{display:flex;width:fit-content;max-width:100%;align-items:center;gap:.5rem;color:var(--muted);padding:.125rem .5rem;margin-left:-.5rem;border-radius:var(--radius-sm)}.run>summary::before{content:"›";width:.6em;text-align:center;transition:transform .15s}.run[open]>summary::before{transform:rotate(90deg)}.run>summary:hover,.step>summary:hover{background:var(--sunken)}.run>summary>span{flex:none}.run>summary>.names{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--text);opacity:.8}
.run-body{margin:.25rem 0 .75rem .1rem;padding-left:.85rem;border-left:1px solid var(--border-strong)}.run-body h4{margin:.6rem 0 .2rem;font-size:12.5px;font-weight:600}.run-body section:first-child h4{margin-top:0}.run-body .dir{margin:.3rem 0 .1rem;font:11.5px ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--muted)}
.steps{list-style:none;margin:0;padding:0}.step{margin:0;font-size:12.5px}.step>summary{display:flex;align-items:center;gap:.4rem;min-width:0;padding:.1rem .35rem;margin-left:-.35rem;border-radius:var(--radius-sm)}.step>summary>*{flex:none}.step>summary code{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11.5px}.step .ic{width:1.3em;text-align:center}.step pre,.step .fields{margin:.25rem 0 .5rem 1.6rem}.step .fields dd{font:11.5px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;max-height:16rem;overflow:auto}
.step-result{margin:0 0 .15rem 1.6rem;font-size:12px;color:var(--muted);overflow-wrap:anywhere}.steps .shot{max-width:min(320px,100%);max-height:200px;margin:.2rem 0 .4rem 1.6rem;cursor:zoom-in}
.tone-add{color:#1a7f37}.tone-change{color:#9a6700}.tone-remove{color:#cf222e}@media (prefers-color-scheme:dark){.tone-add{color:#3fb950}.tone-change{color:#d29922}.tone-remove{color:#f85149}.sys.warn .pill{color:#d29922}}
.job{margin:.5rem 0 1rem;font-size:13px}.job-head{display:flex;flex-wrap:wrap;align-items:center;gap:.25rem .5rem;margin:0 0 .25rem;overflow-wrap:anywhere}
.working{display:flex;align-items:center;gap:.5rem;margin:.5rem 0 1rem;font-size:13px;color:var(--muted);overflow-wrap:anywhere}.pulse{flex:none;width:.5rem;height:.5rem;border-radius:50%;background:var(--accent);animation:pulse 1.2s ease-in-out infinite alternate}@keyframes pulse{to{opacity:.25}}
.skeleton{display:grid;gap:.75rem;opacity:0;animation:appear .2s .15s forwards}.skeleton i{height:1rem;border-radius:var(--radius-sm);background:var(--sunken)}.skeleton i:nth-child(1){width:45%;justify-self:end;height:2.25rem}.skeleton i:nth-child(3){width:70%}@keyframes appear{to{opacity:1}}
.event-title{margin:0 0 .25rem;font-weight:600}.event .raw{margin-top:.35rem;font-size:12px;color:var(--muted)}.event .raw summary{cursor:pointer}.event .raw pre{max-height:20rem;overflow:auto;color:var(--text)}
.file-chip{display:inline-block;margin:.25rem .35rem 0 0;padding:.1rem .6rem;border:1px solid var(--border-strong);border-radius:999px;font-size:12.5px;overflow-wrap:anywhere}
.text.md{white-space:normal}.text.md>:first-child{margin-top:0}.text.md>:last-child{margin-bottom:0}
@media (prefers-reduced-motion:reduce){.pulse,.spin,.skeleton{animation-duration:0s}.run>summary::before{transition:none}}
form>div{align-items:stretch}form button{border-radius:var(--radius);padding:0 1.1rem}form textarea:focus{box-shadow:0 0 0 2px color-mix(in srgb,var(--accent) 18%,transparent)}
form .attach{display:flex;flex-wrap:wrap;gap:.4rem}form .attach:not(:empty){margin-bottom:.5rem}form .attach button{padding:0;border:1px solid var(--border);border-radius:var(--radius-sm);background:none;overflow:hidden;cursor:pointer}form .attach button:hover{border-color:var(--danger)}form .attach img{display:block;height:4rem;width:auto;max-width:8rem;object-fit:cover}
form button{flex:none;white-space:nowrap}
form>div>button{position:relative;z-index:2;min-width:max-content}
#log,#reqs,form#send{padding-inline:max(1.25rem,calc((100% - 48rem)/2))}#log{padding-block:1.5rem}
.msg.out{background:none;border:0;border-radius:0;padding:0;max-width:100%;margin:.25rem 0 1.25rem;line-height:1.65}
.msg.in{background:var(--mine);color:var(--text);border-color:var(--border-strong);border-radius:1.25rem;padding:.5rem 1rem;max-width:80%;margin-block:.5rem 1.25rem}.msg.in a{color:var(--accent);text-decoration:underline}.msg.in .meta{color:var(--muted)}
.msg.out.deploy{background:var(--surface);border:1px solid var(--border);border-left:3px solid var(--accent);border-radius:var(--radius);padding:.6rem .9rem;font-size:13px;line-height:1.55}.msg.out.deploy .deploy-head{font-weight:600;color:var(--accent);margin-bottom:.3rem}.msg.out.deploy .text{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px;white-space:pre-wrap}.msg.out.deploy .fields{margin:.5rem 0 0;padding-top:.5rem;border-top:1px solid var(--border)}
.msg.out.deploy .below{margin-top:.5rem;font-size:12.5px}.below>summary,.stack summary{cursor:pointer}.below>summary{color:var(--muted)}.below .layer{margin-top:.5rem}.below .layer>code{overflow-wrap:anywhere;background:none;padding:0}.msg.out.deploy .below .fields{margin-top:.2rem;padding-top:0;border-top:0}
.stack ol{list-style:none;margin:.5rem 0;padding:0}.stack li{display:flex;align-items:flex-start;gap:.5rem;padding:.35rem .5rem;border-left:3px solid var(--border);font-size:13px}.stack li.in{border-left-color:var(--accent)}.stack li:not(.in) .what{opacity:.55}.stack .what{flex:1;min-width:0;overflow-wrap:anywhere}.stack li label{display:flex;gap:.5rem;cursor:pointer}.item.stack li label input{flex:none;width:auto;margin:.2rem 0 0}#reqs .item.stack li label input{flex:none}#reqs:has(.stack>details[open]){max-height:55%}.stack li .raw{margin-left:1.35rem}.stack li .raw{font-size:12px}.stack li .raw summary{color:var(--muted)}.stack li button{flex:none;padding:.1rem .5rem;font-size:12px;color:var(--muted)}
.msg>.meta{opacity:0;transition:opacity .15s}.msg:hover>.meta{opacity:.7}.msg.out{position:relative}.msg.out>.meta{position:absolute;left:0;bottom:-1.15rem;margin:0}.msg.in{position:relative;width:fit-content;margin-left:auto}.msg.in>.meta{position:absolute;right:calc(100% + .5rem);bottom:.375rem;margin:0;white-space:nowrap}
.msg.pending>.meta{opacity:.8}
form#send{border-top:0;background:var(--bg);padding-block:.5rem 1rem}
form#send>div:not(.attach){gap:.25rem;align-items:flex-end;background:var(--surface);border:1px solid var(--border-strong);border-radius:1.5rem;padding:.375rem .375rem .375rem .5rem;box-shadow:var(--shadow);transition:border-color .12s,box-shadow .12s}
form#send>div:not(.attach):focus-within{border-color:var(--accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--accent) 18%,transparent)}
form#send textarea,form#send textarea:focus{border-color:transparent;box-shadow:none;background:transparent;padding:.375rem .5rem}
form#send>div:not(.attach){flex-direction:column;align-items:stretch}
form#send .composer{display:flex;min-width:0;cursor:text}
form#send .bar{display:flex;align-items:center;justify-content:flex-end;gap:.75rem;position:relative;z-index:2}form#send .composer-foot{display:flex;flex-wrap:wrap;align-items:center;gap:.75rem;font-size:13px;color:var(--muted);font-variant-numeric:tabular-nums}
form#send .composer-foot .model{color:var(--text);opacity:.8}form#send .composer-foot b{font-weight:600}
form#send .composer-foot>span{display:inline-flex;align-items:center;gap:.3rem}
form#send .composer-foot .provider{width:14px;height:14px}form#send .composer-foot .ring{flex:none}
@media (prefers-color-scheme:dark){form#send .composer-foot .provider{filter:invert(1)}}
form#send .composer-foot .warn{color:#c98a00}form#send .composer-foot .danger{color:#d33}
form#send button.send{width:2.25rem;height:2.25rem;min-width:0;padding:0;border-radius:50%;font-size:1.1rem;font-weight:600;line-height:1;align-self:flex-end}
.quote-bar{position:fixed;z-index:45;display:flex;flex-direction:column;gap:.25rem;align-items:stretch;padding:.25rem;border:1px solid var(--border,#8884);border-radius:8px;background:var(--bg,#fff);box-shadow:0 4px 16px #0002;font-size:13px}
.quote-replies{display:flex;flex-wrap:wrap;gap:.25rem;max-width:20rem;min-height:1.6rem;align-items:center}
.quote-bar button{padding:.15rem .6rem}
.quote-wait{padding:0 .4rem;opacity:.5;animation:quote-wait 1s ease-in-out infinite alternate}
@keyframes quote-wait{to{opacity:.15}}
.xb{display:grid;grid-template-columns:minmax(280px,38%) minmax(0,1fr);grid-template-rows:minmax(0,1fr);min-width:0;min-height:0;overflow:hidden}
.xb-side,.xb-read{overflow-y:auto;min-width:0;min-height:0}.xb-side{border-right:1px solid var(--border,#8884)}
.xb-side header{position:sticky;top:0;z-index:1;background:var(--bg,#fff);padding:.75rem 1rem .6rem;border-bottom:1px solid var(--border,#8884)}
.xb-side header .meta{margin:.15rem 0 0}
.xb-tabs{display:flex;align-items:baseline;gap:.35rem}.xb-tabs button{all:unset;cursor:pointer;padding:.15rem .55rem;border-radius:999px;color:var(--muted,#888)}.xb-tabs button.on{background:var(--hover,#8881);color:inherit;font-weight:600}.xb-tabs button:focus-visible{outline:2px solid var(--accent,#2563eb)}
.xb .meta button.link{all:unset;cursor:pointer;text-decoration:underline}
.xb-read{display:flex;flex-direction:column}.xb-read>*{flex:none}.xb-flow{box-sizing:border-box;width:100%;max-width:680px;margin:0 auto;padding:1rem 1.5rem 0}.xb-flow svg{display:block;width:100%;height:58px;margin-top:.25rem}.xb-flow rect.add{fill:var(--ok)}.xb-flow rect.del{fill:var(--danger)}.xb-flow b.add{color:var(--ok)}.xb-flow b.del{color:var(--danger)}.xb-flow line{stroke:var(--border-strong);vector-effect:non-scaling-stroke}.xb-flow .ends{display:flex;justify-content:space-between}
.xb-bar{display:flex;flex-wrap:wrap;gap:.5rem;margin-top:.5rem}.xb-bar input{flex:1 1 9rem;min-width:0;padding:.35rem .6rem;font:inherit}.xb-bar select{font:inherit}
.xb ul{list-style:none;margin:0;padding:0}.xb li{border-bottom:1px solid var(--border,#8882)}
.xb-row{all:unset;box-sizing:border-box;display:flex;gap:.6rem;width:100%;padding:.65rem 1rem;cursor:pointer}
.xb-row:focus-visible{outline:2px solid var(--accent,#2563eb);outline-offset:-2px}.xb li.sel .xb-row,.xb-row:hover{background:var(--hover,#8881)}
.xb .av{flex:none;width:36px;height:36px;border-radius:50%;display:grid;place-items:center;font-weight:600;background:var(--hover,#8882)}
.xb .bd{flex:1;min-width:0;display:block}.xb .top{display:flex;gap:.4rem;align-items:baseline}
.xb .nm{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:55%}
.xb .hd{color:var(--muted);font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1;min-width:0}.xb .dt{color:var(--muted);font-size:13px;flex:none}
.xb .tx{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word;margin-top:.1rem;opacity:.85}
.xb-st{text-align:center;padding:1rem}.xb-read .xb-empty{flex:1;display:grid;place-items:center;margin:0}
.xb-read article{box-sizing:border-box;width:100%;max-width:680px;margin:0 auto;padding:1.25rem 1.5rem 2.5rem}
.xb .rh{display:flex;gap:.75rem;align-items:center;padding-bottom:.9rem;border-bottom:1px solid var(--border,#8884)}.xb .rh .av{width:44px;height:44px;font-size:18px}.xb .rn{font-weight:600;font-size:17px}
.xb .rb{white-space:pre-wrap;word-break:break-word;font-size:16px;line-height:1.6;margin:1rem 0}
.xb .orig{white-space:pre-wrap;word-break:break-word;color:var(--muted);font-size:14px;line-height:1.5;margin:.25rem 0 1.1rem;padding-left:.6rem;border-left:3px solid var(--border,#8884)}
.xb-media{display:grid;gap:4px;margin:0 0 1.1rem;border-radius:12px;overflow:hidden}.xb-media.many{grid-template-columns:1fr 1fr}
.xb-media img,.xb-media video{display:block;width:100%;height:auto;max-height:70vh;object-fit:contain;background:var(--hover)}.xb-media.many img{height:220px;object-fit:cover}
.xb-media-skel{aspect-ratio:16/9;max-height:70vh;margin:0 0 1.1rem;border-radius:12px;background:linear-gradient(90deg,#8881 25%,#8883 50%,#8881 75%);background-size:200% 100%;animation:xb-skel 1.2s ease-in-out infinite}
@keyframes xb-skel{from{background-position:200% 0}to{background-position:-200% 0}}
@media (prefers-reduced-motion:reduce){.xb-media-skel{animation:none}}
.xb-quote{border:1px solid var(--border,#8884);border-radius:12px;padding:.6rem .75rem;margin:0 0 1.1rem}.xb-quote .qt{white-space:pre-wrap;word-break:break-word;margin:.25rem 0 .6rem}.xb-quote .xb-media{margin:0}
.xb .go{display:inline-block;padding:.5rem 1rem;border:1px solid var(--ink);border-radius:999px;background:var(--gloss),var(--go);color:var(--bar-text);text-decoration:none;font:inherit;cursor:pointer}
.xb-acts{display:flex;gap:.5rem;flex-wrap:wrap}
@container (max-width:619px){.xb{grid-template-columns:minmax(0,1fr);grid-template-rows:minmax(0,2fr) minmax(0,3fr)}.xb-side{border-right:0;border-bottom:1px solid var(--border)}.xb-flow{order:1}.xb:not(:has(article)){grid-template-rows:minmax(0,1fr)}.xb:not(:has(article)) .xb-read{display:none}}
.nt{position:relative;display:flex;overflow:hidden;min-width:0;min-height:0;container-type:inline-size;background:var(--surface)}
.nt ul{list-style:none;margin:0;padding:0}.nt li{display:block;margin:0;padding:0;border:0}.nt a{text-decoration:none}.nt :focus-visible{outline:2px solid var(--accent);outline-offset:-2px}
.nt-side{flex:none;box-sizing:border-box;width:248px;overflow-y:auto;padding:.5rem .4rem 2rem;background:var(--bg);border-right:1px solid var(--border)}.nt.no-side .nt-side{display:none}
.nt-side>input{box-sizing:border-box;width:100%;margin:0 0 .5rem;padding:.3rem .6rem;font:inherit;font-size:14px}.nt-side .meta{padding:.25rem .6rem}
.nt-row{display:flex;align-items:center;border-radius:6px;color:var(--muted)}.nt-row:hover{background:var(--hover)}.nt-row.on{background:var(--press);color:var(--text);font-weight:600}
.nt-row a{flex:1;min-width:0;padding:.3rem .5rem .3rem .25rem;font-size:14px;line-height:20px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:inherit;border-radius:6px}
.nt-ic{all:unset;box-sizing:border-box;flex:none;display:grid;place-items:center;width:24px;height:24px;border-radius:5px;color:var(--muted)}button.nt-ic{cursor:pointer}button.nt-ic:hover{background:var(--press)}
.nt-chev svg{transition:transform .12s}.nt-chev.open svg{transform:rotate(90deg)}
.nt-more{all:unset;box-sizing:border-box;cursor:pointer;display:block;width:100%;padding:.3rem .5rem;font-size:13px;color:var(--muted);border-radius:6px}.nt-more:hover{background:var(--hover)}
.nt-hits a{display:block;padding:.35rem .6rem;border-radius:6px;color:var(--text);font-size:14px;line-height:20px}.nt-hits a:hover{background:var(--hover)}.nt-hits a.on{background:var(--press)}.nt-hits span,.nt-hits small{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.nt-hits small{color:var(--muted);font-size:12px}
.nt-page{position:relative;flex:1;min-width:0;display:flex;flex-direction:column}
.nt-bar{flex:none;display:flex;align-items:center;gap:.4rem;height:44px;padding:0 .75rem;font-size:14px}
.nt-crumbs{flex:1;min-width:0;display:flex;align-items:center;white-space:nowrap;overflow:hidden}.nt-crumbs a,.nt-crumbs span{padding:.15rem .35rem;border-radius:5px;overflow:hidden;text-overflow:ellipsis;color:var(--text)}.nt-crumbs a{flex:0 1 auto;color:var(--muted)}.nt-crumbs span{flex:0 1 auto}.nt-crumbs a:hover{background:var(--hover)}.nt-crumbs i{flex:none;color:var(--muted);opacity:.5;font-style:normal}
.nt-at{flex:none;font-size:12px;color:var(--muted)}
.nt-scroll{flex:1;min-height:0;overflow-y:auto;scroll-padding-top:1rem}.nt-none{text-align:center;padding:4rem 1rem;color:var(--muted)}
.nt article{box-sizing:border-box;max-width:820px;margin:0 auto;padding:2rem clamp(1.25rem,6cqw,3.5rem) 30vh;overflow-wrap:anywhere}.nt article>h1{font-size:32px;font-weight:700;line-height:1.25;letter-spacing:-.01em;margin:0 0 1.25rem}.nt article>h1 small{display:block;margin-top:.4rem;font-size:15px;font-weight:400;line-height:1.5;letter-spacing:0;color:var(--muted)}
.nt-body{font-size:16px;line-height:1.65}.nb{padding:3px 0}.nb>*{margin:0}.nt-body h2,.nt-body h3,.nt-body h4{color:var(--text);line-height:1.35;font-weight:650;margin:0}.nt-body h2{font-size:24px;padding-top:1.5rem}.nt-body h3{font-size:20px;padding-top:1.1rem}.nt-body h4{font-size:17px;padding-top:.75rem}.nt-body .nb:first-child :is(h2,h3,h4){padding-top:0}
.nb.li{display:grid;grid-template-columns:1.6rem minmax(0,1fr);padding-left:calc(var(--depth)*1.6rem)}.nb .mk{user-select:none;color:var(--text);opacity:.75;padding-left:.2rem;white-space:nowrap}.nb.done>div{color:var(--muted);text-decoration:line-through}
.nt-body code{font-size:.86em;padding:.1em .3em;border-radius:4px;background:var(--hover)}.nt-body pre{padding:.9rem 1rem;border-radius:6px;background:var(--sunken);font-size:14px;line-height:1.5}.nt-body .nb blockquote{margin:0;padding:.1rem 0 .1rem .9rem;border-left:3px solid var(--text);color:inherit}.nt-body hr{border:0;border-top:1px solid var(--border);margin:.75rem 0}.nt-body .table{margin:.4rem 0}.nt-body table{font-size:15px}.nt-body th{background:var(--sunken);font-weight:600}
.nt-body a{color:inherit;text-decoration:underline;text-decoration-color:var(--border-strong);text-underline-offset:3px}.nt-body a:hover{text-decoration-color:currentColor}.nt-body a.note-link{font-weight:550}
.nb,.nt article>h1{cursor:text}.nb a,.nb input{cursor:pointer}.nb .mk input{margin:0;width:16px;height:16px;vertical-align:-2px}
.nt textarea.nt-edit{display:block;box-sizing:border-box;width:100%;margin:0;padding:3px 0;border:0;border-radius:2px;min-height:0;box-shadow:0 0 0 5px var(--sunken);background:var(--sunken);color:var(--text);font:inherit;line-height:inherit;resize:none;overflow:hidden;outline:none}.nt textarea.nt-title{font-size:32px;font-weight:700;line-height:1.25;letter-spacing:-.01em;margin-bottom:1.25rem}
.nt textarea.nt-name{flex:1;min-width:0;min-height:0;box-sizing:border-box;margin:0;padding:.3rem .25rem;border:0;background:transparent;color:var(--text);font:inherit;font-size:14px;line-height:20px;resize:none;overflow:hidden}
.nt-add{opacity:0}.nt-row:hover .nt-add,.nt-row.on .nt-add,.nt-add:focus-visible{opacity:1}
.nt-end{all:unset;display:block;width:100%;min-height:5rem;padding-top:3px;cursor:text;color:var(--muted)}.nt-end .sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
.nt-lost{margin:1rem clamp(1.25rem,6cqw,3.5rem);padding:.75rem 1rem;border:1px solid var(--danger);border-radius:8px}.nt-lost button{float:right}.nt-lost pre{white-space:pre-wrap;margin:.5rem 0 0;font:inherit}
.nt-sub{margin-top:.5rem!important}.nt-sub a{display:flex;align-items:center;gap:.5rem;padding:.3rem .3rem;border-radius:6px;color:var(--text);font-size:16px}.nt-sub a:hover{background:var(--hover)}.nt-sub svg{flex:none;color:var(--muted)}.nt-sub a span{min-width:0;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.nt-src{margin-top:3rem;padding-top:.75rem;border-top:1px solid var(--border)}
.nt-toc{position:absolute;top:84px;right:6px;z-index:2}.nt-toc .lines{display:grid;justify-items:end;gap:8px;padding:8px 6px}.nt-toc .lines i{height:2px;border-radius:2px;background:var(--border-strong)}.nt-toc .lines i.on{background:var(--text)}
.nt-toc .list{position:absolute;top:0;right:0;width:260px;max-height:60vh;overflow-y:auto;padding:.4rem;border:1px solid var(--border);border-radius:10px;background:var(--surface);box-shadow:0 4px 16px #0002;opacity:0;visibility:hidden;transition:opacity .12s}.nt-toc:hover .list,.nt-toc:focus-within .list{opacity:1;visibility:visible}
.nt-toc .list button{all:unset;box-sizing:border-box;display:block;width:100%;padding:.25rem .5rem;border-radius:5px;font-size:13px;line-height:18px;color:var(--muted);cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.nt-toc .list button:hover{background:var(--hover)}.nt-toc .list button.on{color:var(--text);font-weight:600}
@container (max-width:619px){.nt-side{position:absolute;inset:44px auto 0 0;z-index:3;width:min(300px,86cqw);box-shadow:4px 0 16px #0002}.nt article>h1{font-size:26px}.nt-at,.nt-toc{display:none}}
@media (prefers-reduced-motion:reduce){.nt *{transition:none!important}}
.news-body .table{overflow-x:auto;margin:.6rem 0}.news-body table{border-collapse:collapse}.news-body th,.news-body td{padding:.35rem .6rem;border:1px solid var(--border);text-align:left;vertical-align:top;min-width:5rem}
.news-body li.in1{margin-left:1.25rem}.news-body li.in2{margin-left:2.5rem}
.more-log{display:block;margin:.5rem auto 1rem;padding:.35rem .9rem;border:1px solid var(--line,#8884);border-radius:999px;background:none;color:inherit;font:inherit;font-size:.85em;opacity:.75;cursor:pointer}.more-log:hover{opacity:1}
.day-rule{display:flex;align-items:center;gap:.6rem;margin:1rem 0 .5rem;font-size:11px;color:var(--muted,#888)}
.day-rule::before,.day-rule::after{content:"";flex:1;border-top:1px solid var(--muted,#8884);opacity:.4}
.cards{display:flex;flex-direction:column;gap:.75rem}.cards>header{display:flex;justify-content:space-between;align-items:center;min-height:0;padding:0;border:0;background:none}.cards>header h2{margin:0;font-size:14px;font-weight:600}.cards>header .meta{font-variant-numeric:tabular-nums}
.deck{display:grid;grid-template-columns:minmax(0,1fr);touch-action:pan-y}.card-news{grid-area:1/1;box-sizing:border-box;min-width:0;padding:1.25rem;display:flex;flex-direction:column;background:var(--surface);border:1px solid var(--border);border-radius:var(--radius)}.card-news.off{visibility:hidden}
.card-news .card-top{margin:0 0 .75rem;font-size:13px;color:var(--muted)}
.card-news h3{font-size:20px;line-height:1.35;font-weight:700;margin:0 0 .75rem;word-break:keep-all;overflow-wrap:anywhere;text-wrap:balance}
.card-news ul{list-style:none;margin:0;padding:0;font-size:15px;line-height:1.6;word-break:keep-all;overflow-wrap:anywhere}.card-news li+li{margin-top:.4rem}
.card-news .card-why{margin:.9rem 0 0;padding:.75rem 1rem;border-radius:var(--radius-sm);background:var(--accent-soft);font-size:14px;word-break:keep-all;overflow-wrap:anywhere}
.card-news .card-foot{margin-top:auto;padding-top:1.25rem;display:flex;flex-wrap:wrap;justify-content:space-between;gap:.25rem 1rem;font-size:13px;color:var(--muted)}.card-news .card-foot a{margin-left:auto}
.cards-nav{display:grid;grid-template-columns:1fr 1.6fr 1fr;gap:.5rem}.cards-nav button{min-height:2.75rem}
.new-rule{display:flex;align-items:center;gap:.6rem;margin:1rem 0 .6rem;font-size:12px;font-weight:600;color:var(--danger)}
.new-rule::before,.new-rule::after{content:"";flex:1;border-top:1px solid currentColor;opacity:.6}
.msg>.meta .unread-from{all:unset;cursor:pointer;text-decoration:underline;text-underline-offset:2px}.msg>.meta .unread-from:focus-visible{outline:2px solid var(--accent);outline-offset:2px}.msg:not(.sys):focus-within>.meta{opacity:.7}
@media (hover:none){.msg:has(.unread-from)>.meta{opacity:.7}}
#side .marks .unread{min-width:1.2em;padding:0 .35em;border-radius:1em;background:var(--accent);color:var(--accent-text);font-size:12px;font-weight:600;line-height:1.5;text-align:center}#side a.has-unread .tt:first-child{font-weight:700}
.usage-rule{position:relative;margin:.75rem 0}
.usage-rule hr{margin:0;border:0;border-top:1px dashed var(--muted,#8888)}
.usage-rule span{position:absolute;right:100%;top:50%;transform:translateY(-50%);padding-right:.4rem;white-space:nowrap;font-size:11px;line-height:1}
@media (max-width:1100px){.usage-rule span{right:auto;left:0;background:var(--bg)}}@media (max-width:640px){.msg.in{max-width:76%}}
.quote-bar input{width:12rem;padding:.15rem .4rem;font:inherit}
form#send p.topic{display:flex;align-items:center;gap:.25rem;margin:0 0 .5rem;font-size:13px;color:var(--muted)}
form#send p.topic span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
form#send p.topic button{flex-shrink:0;min-width:0;padding:0 .25rem;border:0;background:none;color:var(--muted);cursor:pointer}
.chat>header{position:relative;padding-right:8.5rem}.wk-toggle{position:absolute;right:.75rem;top:.6rem;display:flex;align-items:center;gap:.4rem;height:1.8rem;padding:0 .6rem;border:0;border-radius:6px;background:none;color:var(--muted);font-size:13px;white-space:nowrap}.wk-toggle:hover,.wk-toggle[aria-pressed=true]{background:var(--hover);color:var(--text)}
@media (max-width:640px){.chat>header{padding-right:3.75rem}.wk-toggle span{display:none}}
body.work-open{grid-template-columns:16rem minmax(0,1fr) minmax(22rem,42%)}
#work{--wk-add:#1a7f37;--wk-del:#c02a37;--wk-stars:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='224' height='224' fill='%23fff'%3E%3Cpath d='M42 16q2 14 14 16-12 2-14 16-2-14-14-16 12-2 14-16zM168 104q1.500 9 9 10-7.500 1-9 10-1.500-9-9-10 7.500-1 9-10zM84 170q1 6 6 7-5 1-6 7-1-6-6-7 5-1 6-7z' opacity='.8'/%3E%3C/svg%3E");--wk-mono:ui-monospace,SFMono-Regular,Menlo,"Apple SD Gothic Neo",monospace;grid-column:3;grid-row:1;min-width:0;min-height:0;display:flex;flex-direction:column;background:var(--surface);color:var(--text);border-left:1px solid var(--border);font-size:12.5px}
@media (prefers-color-scheme:dark){#work{--wk-add:#3fb950;--wk-del:#ff7b72}}
#work button:where(:not(.chat-win *,.app-body *,#send *)){border:0;background:none;color:var(--muted);font-size:12.5px;line-height:1.4}#work button:where(:not(.chat-win *,.app-body *,#send *)):hover{background:var(--hover);color:var(--text)}#work :focus-visible:where(:not(.chat-win,.chat-win *,.app-win,.app-body *,#send *)){outline:2px solid var(--accent);outline-offset:-2px}
.wk-dot{flex:none;width:.5rem;height:.5rem;border-radius:50%;background:#3fb950}#work .wk-follow{flex:none;color:var(--accent)}#work .wk-close{flex:none;font-size:18px;line-height:1}
.wk-desk{position:relative;flex:1;min-height:0;overflow:clip;cursor:grab;touch-action:none;user-select:none;background:var(--wk-stars) var(--x) var(--y)/calc(224px*var(--k)) calc(224px*var(--k)),linear-gradient(var(--grid) 1px,transparent 1px) var(--x) var(--y)/calc(28px*var(--k)) calc(28px*var(--k)),linear-gradient(90deg,var(--grid) 1px,transparent 1px) var(--x) var(--y)/calc(28px*var(--k)) calc(28px*var(--k)),var(--desk)}.wk-desk:active{cursor:grabbing}
.wk-world{position:absolute;top:0;left:0;width:0;height:0;transform:translate(var(--x),var(--y)) scale(var(--k));transform-origin:0 0}.wk-desk.glide,.wk-desk.glide>.wk-world{transition:transform .6s cubic-bezier(.3,.7,.2,1),background-position .6s cubic-bezier(.3,.7,.2,1),background-size .6s cubic-bezier(.3,.7,.2,1)}
.wk-win{position:absolute;box-sizing:border-box;display:flex;flex-direction:column;overflow:hidden;background:var(--surface);color:var(--text);border:2px solid var(--ink);border-radius:10px 10px 4px 4px;box-shadow:4px 4px 0 var(--drop);animation:wk-open .28s cubic-bezier(.2,.9,.3,1.2)}.wk-win.chat-win{--c:var(--c-chat)}.wk-win.app-win{--c:var(--c-app)}.wk-win.on{box-shadow:7px 7px 0 var(--drop)}@keyframes wk-open{from{opacity:0;transform:scale(.86)}}
.wk-win.terminal{--surface:#17191d;--sunken:#21242a;--text:#dcdde1;--muted:#a0a2ab;--border:#30333a;--border-strong:#30333a;--accent:#6ea8fe;--wk-add:#3fb950;--wk-del:#ff7b72;color-scheme:dark}
.wk-bar{flex:none;display:flex;align-items:center;gap:.45rem;height:32px;margin:0;padding:0 .7rem;background:var(--gloss),var(--c);border-bottom:2px solid var(--ink);color:var(--bar-text);font-size:12px;font-weight:400;cursor:move;touch-action:none}.wk-bar svg{flex:none}.wk-bar b{flex:none;font-weight:800}.wk-bar span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wk-screen{flex:none;background:var(--sunken)}.wk-screen .shot{display:block;max-width:100%;max-height:var(--wk-screen);margin:0 auto;border:0;border-radius:0;cursor:zoom-in}#work-browser:not(:empty)+.shot{display:none}#work-browser:not(:empty),.wk-screen:has(>.shot){border-bottom:1px solid var(--border)}
.wk-wrap{position:relative;flex:1;min-width:0;min-height:0;display:flex}.wk-body{flex:1;min-width:0;overflow:auto;overscroll-behavior:contain;padding:.6rem .8rem .9rem;cursor:auto;touch-action:pan-y;user-select:text;font:12.5px/1.6 var(--wk-mono)}#work .to-end{background:var(--surface);color:var(--text)}
.wk-docs{flex:1;min-height:0;display:flex}.wk-tree{position:relative;flex:0 0 36%;max-width:210px;padding:.4rem;background:var(--sunken);border-right:1px solid var(--border)}.wk-tree,.wk-page{font:12.5px/1.55 inherit;font-family:inherit}
.wk-find{display:flex;align-items:center;gap:.35rem;margin:0 0 .4rem;padding:.2rem .45rem;border:1px solid var(--border);border-radius:6px;background:var(--surface);color:var(--muted)}.wk-find svg,.wk-row svg{flex:none}.wk-find span,.wk-row span{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#work .wk-row{box-sizing:border-box;display:flex;align-items:center;gap:.35rem;width:100%;margin:0;padding:.2rem .4rem;border-radius:5px;color:var(--muted);font-size:12.5px;line-height:1.4;text-align:left}#work button.wk-row{color:var(--text)}#work .wk-row[aria-current]{background:var(--press);font-weight:600}.wk-row i{flex:none;display:flex;color:var(--accent)}.wk-hit small{display:block;overflow:hidden;text-overflow:ellipsis;font-size:11.5px;color:var(--muted)}
.wk-page{overflow-wrap:anywhere}.wk-did{margin:0 0 .6rem;padding:0 0 .1rem;border-bottom:1px solid var(--border)}.wk-page .wk-diff{font-family:var(--wk-mono)}.wk-title{margin:0 0 .5rem;font-size:17px;line-height:1.35}.wk-page .nb{cursor:auto}.wk-page .nb p{margin:.15rem 0}.wk-page .nb :is(h2,h3,h4){margin:.5rem 0 .1rem;font-size:14px;color:var(--text)}.wk-page pre{overflow:auto;font-size:12px}.wk-none{color:var(--muted)}
#work .wk-tools .wk-in{padding-left:1.5rem}#work .wk-tools .off{color:var(--muted)}#work .wk-tools .hit{background:color-mix(in srgb,var(--accent) 12%,transparent)}.wk-row small{flex:none;font-size:11px;font-weight:400;color:var(--muted)}.wk-run .wk-line>svg{margin-right:.35em;vertical-align:-.15em;color:var(--accent)}.wk-run.wk-call{margin-bottom:.3rem}.wk-when{margin:0 0 .3rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--muted)}.wk-log{flex:1;min-height:0;display:flex}.wk-log .wk-body{font-family:inherit}.wk-did-row{display:grid;grid-template-columns:7.5em minmax(0,1fr) 1em;gap:0 .7rem;padding:.3rem 0}.wk-did-row>b{font-weight:600;color:var(--muted);overflow-wrap:anywhere}.wk-did-row p{margin:0;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3;overflow:hidden;overflow-wrap:anywhere}.wk-did-row .note{-webkit-line-clamp:2;color:var(--muted);font-size:12px}.wk-did-row .typed,.wk-did-row .wk-out{font-family:var(--wk-mono)}.wk-did-row .wk-rest,.wk-did-row .shot{margin-left:0}.wk-did-row.failed>b,.wk-did-row.failed .wk-end{color:var(--wk-del)}.wk-did-row .wk-end{margin:0}:is(.wk-run,.wk-did-row)+.wk-when{margin-top:.8rem;padding-top:.5rem;border-top:1px solid var(--border)}.wk-when time{margin-right:.6em;font-weight:600;color:var(--text)}.wk-end{margin-left:.5em;font-style:normal;color:var(--muted)}.failed .wk-end{color:var(--wk-del);font-weight:600}.wk-hits{display:flex;flex-wrap:wrap;gap:0 .7rem}#work .wk-hits button{padding:0;font:inherit;color:var(--accent);text-align:left}.wk-only{display:flex;flex-wrap:wrap;align-items:baseline;gap:0 .7rem;margin:0 0 .6rem;padding:0 0 .4rem;border-bottom:1px solid var(--border)}#work .wk-only button{padding:0 .3rem;color:var(--accent)}.wk-only span{flex-basis:100%;color:var(--muted)}
.wk-line{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}.wk-line b{font-weight:600;color:var(--accent)}.wk-line b.ps{color:var(--wk-add)}.wk-call{margin:0 0 .5rem}
.wk-out{color:var(--muted);white-space:pre-wrap;overflow-wrap:anywhere;padding-left:1.25rem}.wk-call.failed>.wk-out{color:var(--wk-del)}
.wk-diff{margin:.25rem 0;padding:.35rem .5rem;border-radius:6px;background:var(--sunken);color:var(--muted);white-space:pre-wrap;overflow-wrap:anywhere}.wk-diff .add{color:var(--wk-add)}.wk-diff .del{color:var(--wk-del)}
.wk-rest{margin:0 0 0 1.25rem;font-size:inherit}.wk-rest>summary{width:fit-content;color:var(--accent);cursor:pointer}.wk-rest>.wk-out{padding-left:0}#work .wk-older{display:block;margin:0 auto .75rem}
.wk-body .shot{max-width:min(320px,100%);max-height:200px;margin:.25rem 0 0 1.25rem;cursor:zoom-in}
.wk-cursor{display:inline-block;width:.55em;height:1.1em;margin-left:.35em;vertical-align:-.2em;background:currentColor;animation:wk-blink 1.1s steps(2,jump-none) infinite}@keyframes wk-blink{to{opacity:0}}
.wk-note{position:absolute;box-sizing:border-box;width:230px;height:104px;margin:0;padding:.5rem .7rem;overflow:hidden;background:#ffe9a3;color:#4a3b10;border-radius:2px 2px 10px 2px;box-shadow:0 3px 8px #0003;font-size:12.5px;line-height:1.5;overflow-wrap:anywhere}.wk-note time{display:block;font-size:11px;opacity:.75}
.wk-hand{position:absolute;top:0;left:0;z-index:91;pointer-events:none;fill:#fff;stroke:#111;stroke-width:1.5;stroke-linejoin:round;filter:drop-shadow(0 2px 2px #0005);transition:transform .26s cubic-bezier(.3,.7,.2,1)}
/* As long as PULL in app/work.tsx. The hand has a window by its corner, so both move alike. The windows have it at all times: given with .arrange it comes too late, as whatever measures the page before that has them jump. */
.wk-desk.arrange .wk-hand{transition:transform .56s cubic-bezier(.4,.1,.2,1)}
.wk-win.hers{transition:left .56s cubic-bezier(.4,.1,.2,1),top .56s cubic-bezier(.4,.1,.2,1),width .56s cubic-bezier(.4,.1,.2,1),height .56s cubic-bezier(.4,.1,.2,1),transform .25s,opacity .25s,visibility .25s}
/* The form in front of her hides her legs: she sits on its edge, whatever its height. */
.wk-who{flex:none;order:-1;box-sizing:border-box;width:min(46rem,calc(100% - 28px));margin:0 auto -34px;padding-left:12px;display:flex;align-items:flex-end;gap:10px;pointer-events:none}.wk-foot:has(>.wk-ask)>.wk-who{width:min(34rem,calc(100% - 28px))}
.wk-say{box-sizing:border-box;max-width:min(260px,calc(100% - 112px));margin-bottom:46px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:.2rem .65rem;border-radius:12px 12px 12px 2px;background:var(--surface);color:var(--text);border:1px solid var(--border-strong);font-size:12px}
.wk-talk{box-sizing:border-box;width:max-content;max-width:min(400px,calc(100% - 112px));margin-bottom:46px;display:flex;flex-direction:column;gap:.4rem;padding:.5rem .75rem;border-radius:14px 14px 14px 2px;background:var(--surface);color:var(--text);border:1px solid var(--border-strong);box-shadow:0 6px 18px #0000001f;font-size:13px;line-height:1.5;pointer-events:auto;cursor:auto;user-select:text}.wk-doing{margin:0;font-size:12px;color:var(--muted)}.wk-said{max-height:9.75rem;overflow:auto;overscroll-behavior:contain;touch-action:pan-y;overflow-wrap:anywhere}
.wk-talk .item{max-height:11rem;margin:0;padding:0;overflow:auto;overscroll-behavior:contain;border:0;border-radius:0;box-shadow:none;background:none}.wk-said~.item,.wk-talk .item+.item{padding-top:.4rem;border-top:1px solid var(--border)}.wk-talk .item .q{margin:0;font-size:13px;font-weight:600;overflow-wrap:anywhere}.wk-talk .item summary.q{cursor:pointer}.wk-talk .item p{display:flex;flex-wrap:wrap;gap:.3rem;margin:.4rem 0 0}.wk-talk .item input:not([type=radio]){flex:1 1 8rem;min-width:0}#work .wk-talk .item button{padding:.2rem .6rem;border:1px solid var(--border-strong);border-radius:6px;color:var(--text)}
.wk-bot{display:block;flex:none;overflow:visible;transform-origin:50% 75%}.wk-bot *{pointer-events:auto;cursor:pointer}.wk-bot .line{fill:none;stroke-linecap:round;stroke-linejoin:round}.wk-bot .ink{stroke:#4a1c4e;stroke-width:2.4;stroke-linejoin:round;stroke-linecap:round}.wk-bot .hair{fill:url(#ara-hair)}.wk-bot .tail{fill:url(#ara-tail)}.wk-bot .skin{fill:url(#ara-skin)}.wk-bot .iris{fill:url(#ara-iris)}.wk-bot .tights{fill:url(#ara-tights)}.wk-bot .gold{fill:url(#ara-gold);stroke:#8a5210;stroke-width:1.5;stroke-linejoin:round}.wk-bot .deep{fill:#5a1a62}.wk-bot .dim{fill:#74217a}.wk-bot .lit{fill:#e58ad2;opacity:.85}.wk-bot .shade{fill:#f0b3ac;opacity:.7}.wk-bot .white{fill:#fff}.wk-bot .fold{fill:#dcd7ec}.wk-bot .dusk{fill:#c9b9da}.wk-bot .lining{fill:#5b3566}.wk-bot .plum{fill:#7a2c78}.wk-bot .skirt{fill:#dad7e6}.wk-bot .lash{fill:#2c0f30}.wk-bot .pupil{fill:#3d0d38}.wk-bot .glow{fill:#ffa6d6}.wk-bot .mouth{fill:#c9504f;stroke-width:1.8}.wk-bot .blush{fill:#ff8f8f;opacity:.45}
.wk-bot .trim{stroke:#7a2c5c;stroke-width:4}.wk-bot .hem{stroke:#7a2c5c;stroke-width:3}.wk-bot .pleat{stroke:#a29cbd;stroke-width:2}.wk-bot .strap{stroke:#e5a52a;stroke-width:3}.wk-bot .cord{stroke:#2b1a30;stroke-width:1.5}.wk-bot .stripe{stroke:#8f88ab;stroke-width:1.6}.wk-bot .strand{stroke:#6a1f70;stroke-width:1.8}.wk-bot .shine{stroke:#d467bf;stroke-width:3.5}.wk-bot .brow{stroke:#4a1550;stroke-width:3}.wk-bot .under{stroke:#8c3a5c;stroke-width:1.7}.wk-bot .finger{stroke:#c97a78;stroke-width:1.5}.wk-bot .nose{stroke:#e08a80;stroke-width:2}.wk-bot .lip{stroke:#8c3a48;stroke-width:2.4}.wk-bot .hatch{stroke:#ef7078;stroke-width:1.6}
.wk-bot .bone,.wk-bot .head{transition:transform .35s cubic-bezier(.3,1.35,.5,1)}.wk-bot .head{transform-origin:120px 168px;animation:wk-nod 1.7s .15s ease-in-out infinite alternate}.wk-bot .body{transform-origin:120px 244px;animation:wk-breathe 1.7s ease-in-out infinite alternate}@keyframes wk-breathe{to{scale:1 1.02}}@keyframes wk-nod{to{translate:0 -1.8px}}
.wk-bot .lock{transform-origin:58px 104px;animation:wk-sway 1.7s .35s ease-in-out infinite alternate}.wk-bot .pony,.wk-bot .trail{transform-origin:72px 50px}.wk-bot .pony{animation:wk-sway 1.7s .55s ease-in-out infinite alternate}@keyframes wk-sway{from{rotate:-1.5deg}to{rotate:2.5deg}}
.wk-bot .trail{transition:transform .8s cubic-bezier(.3,1.9,.5,1)}.wk-bot.move .trail{transform:rotate(10deg)}.wk-bot.move.left .trail{transform:rotate(-10deg)}
.wk-bot .eyes{transform-box:fill-box;transform-origin:center;animation:wk-wink 4.600s infinite}.wk-bot{transition:rotate .35s cubic-bezier(.3,1.35,.5,1)}.wk-bot.move{rotate:4deg}.wk-bot.move.left{rotate:-4deg}
@keyframes wk-wink{0%,95%,to{transform:scaleY(1)}97.500%{transform:scaleY(.1)}}
.wk-stage{position:relative;flex:1;min-height:0;display:flex}.wk-stage>.wk-desk{min-width:0}
.wk-ask{position:relative;z-index:1;flex:none;margin:0 auto 14px;box-sizing:border-box;width:min(34rem,calc(100% - 28px));display:flex;align-items:flex-end;gap:.25rem;padding:.3rem .3rem .3rem .6rem;background:var(--surface);border:2px solid var(--ink);border-radius:1.5rem;box-shadow:4px 4px 0 var(--drop);font-size:14px;line-height:1.5}.wk-ask:focus-within{border-color:var(--accent);box-shadow:4px 4px 0 var(--drop),0 0 0 3px color-mix(in srgb,var(--accent) 18%,transparent)}#work .wk-ask .cm-content:focus-visible{outline:none}
.wk-ask-text{flex:1;min-width:0;display:flex;cursor:text}#work .wk-ask>button{flex:none;width:2.25rem;height:2.25rem;padding:0;border:1px solid var(--ink);border-radius:50%;background:var(--gloss),var(--go);color:var(--bar-text);font-size:1.1rem;font-weight:600;line-height:1}#work .wk-ask>button:hover{filter:brightness(1.08)}
.wk-foot{flex:none;position:relative;z-index:2;height:0;display:flex;flex-direction:column;justify-content:flex-end;font-size:14.5px}.wk-foot.under{height:auto}.wk-foot .to{margin:0;font-size:12px;line-height:1.4;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.wk-foot.under .to{display:none}
.wk-foot:not(.under)>#send{position:relative;z-index:1;flex:none;margin:0 auto 14px;box-sizing:border-box;width:min(46rem,calc(100% - 28px));display:grid;grid-template-columns:auto minmax(0,1fr);align-items:end;gap:.2rem .5rem;padding:.5rem .5rem .4rem .75rem;background:var(--surface);border:2px solid var(--ink);border-radius:1.25rem;box-shadow:4px 4px 0 var(--drop)}.wk-foot:not(.under)>#send:focus-within{border-color:var(--accent);box-shadow:4px 4px 0 var(--drop),0 0 0 3px color-mix(in srgb,var(--accent) 18%,transparent)}
.wk-foot:not(.under)>#send>.box{display:contents}.wk-foot:not(.under)>#send>.attach{order:2;margin:0;padding-bottom:.25rem}.wk-foot:not(.under)>#send>.attach img{height:2.25rem}.wk-foot:not(.under) .bar{order:3}.wk-foot:not(.under) .composer{order:1;grid-column:1/-1;margin-left:-.5rem}.wk-foot:not(.under)>#send>p{grid-column:1/-1;margin:0}
.wk-dock{display:flex;min-width:0;overflow-x:auto}.wk-dock button{position:relative;flex:none}#work .wk-dock button.out{color:var(--text)}#work .wk-dock button.on{background:var(--gloss),var(--pick);color:var(--bar-text);box-shadow:inset 0 0 0 1px var(--ink)}.wk-dock button.out::after{content:"";position:absolute;left:50%;bottom:2px;width:4px;height:4px;margin-left:-2px;border-radius:50%;background:currentColor}
.wk-stage>.wk-dock{position:absolute;z-index:3;top:8px;left:50%;translate:-50%;display:flex;gap:2px;box-sizing:border-box;max-width:calc(100% - 28px);padding:3px 5px;overflow-x:auto;border:2px solid var(--ink);border-radius:999px;background:var(--dock);box-shadow:3px 3px 0 var(--drop)}.wk-stage>.wk-dock button{flex:none;display:flex;align-items:center;gap:.35rem;height:34px;padding:0 .65rem 3px;border-radius:999px;color:var(--text);white-space:nowrap}
.wk-win{transition:transform .25s,opacity .25s,visibility .25s;transform-origin:50% 0}.wk-win.shut{visibility:hidden;opacity:0;transform:translateY(-60px) scale(.3);animation:none}#work button:is(.wk-min,.chat-close){border:1px solid var(--ink);border-radius:4px;background:linear-gradient(#fff,#d5dff5);color:var(--bar-text);font-weight:700;line-height:1}#work .wk-min{flex:none;width:20px;height:20px;margin-left:-.35rem;padding:0;font-size:14px}
.wk-status{flex:none;display:flex;align-items:center;gap:.2rem;padding:.3rem .5rem;background:var(--sunken);border-top:2px solid var(--ink)}.wk-status button{display:flex;align-items:center;height:28px;padding:0 .4rem}.wk-gap{flex:1}.wk-status .wk-name{display:none}#work .wk-status .wk-asks{flex:none;margin-left:.4rem;padding:0 .6rem;border-radius:6px;background:var(--accent);color:var(--accent-text);font-weight:600}.wk-desk.far .wk-win{cursor:pointer}.wk-desk.far .wk-win>*{pointer-events:none}.wk-desk.far .wk-win.on{box-shadow:0 0 0 calc(2px/var(--k)) var(--accent)}
.wk-far{position:absolute;inset:0;z-index:5;box-sizing:border-box;padding:calc(8px/var(--k)) calc(10px/var(--k));overflow:hidden;background:var(--surface);color:var(--muted);font-family:system-ui,sans-serif;font-size:calc(12.5px/var(--k));line-height:1.4;opacity:0;pointer-events:none;transition:opacity .2s}.wk-desk.far .wk-far{opacity:1}
.wk-far p{margin:0;overflow-wrap:anywhere;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}.wk-far p:first-child{display:flex;align-items:center;gap:calc(6px/var(--k));margin-bottom:calc(3px/var(--k));color:var(--text);font-size:calc(14px/var(--k));white-space:nowrap}.wk-far svg{flex:none;width:1em;height:1em}
/* A picture says more from afar than words: they only stand under it. */
.wk-win:has(>.wk-screen>.shot,#work-browser:not(:empty))>.wk-far{top:auto}
/* Of the small windows under the one in use too, only the last thing done is shown, under the name in their bar. */
.wk-win.small{cursor:pointer}.wk-win.small>:not(.wk-bar,.chat-edge){pointer-events:none}.wk-desk:not(.far) .wk-win.small>.wk-far{top:32px;opacity:1}.wk-desk:not(.far) .wk-win.small:has(>.wk-screen>.shot,#work-browser:not(:empty))>.wk-far{opacity:0}.wk-desk:not(.far) .wk-win.small>.wk-far>p:first-child{display:none}.wk-win.small>.wk-bar{cursor:pointer}
@media (prefers-reduced-motion:reduce){#work *{animation:none!important;transition:none!important}.wk-desk{transition:none!important}}
@media (min-width:1001px){body.work-open{--wk-w:42%}}
@media (max-width:1000px){body.work-open{grid-template-columns:16rem minmax(0,1fr)}#work{position:fixed;inset:0 0 0 auto;z-index:40;width:min(100vw,34rem);box-sizing:border-box;box-shadow:0 0 24px #0006}}
@media (max-width:640px){body.work-open{grid-template-columns:minmax(0,1fr)}#work{width:100vw;border-left:0}.wk-status .wk-zoom{display:none}.wk-status{gap:0;padding:0 .25rem}.wk-status .wk-gap{display:none}.wk-status button{flex:0 0 auto;justify-content:center;height:44px;padding:0 .1rem}#work .wk-status .wk-close{flex:none;width:36px}#work .wk-min{width:36px;height:32px}.wk-far{padding:calc(6px/var(--k))}.wk-far p:first-child{gap:calc(4px/var(--k));font-size:calc(12.5px/var(--k))}.wk-status>.wk-dock{flex:1 1 auto}.wk-status>.wk-dock button{flex:0 0 44px}}
body.work-open:has(#work.whole){--wk-w:0px;grid-template-columns:16rem minmax(0,1fr)}#work.whole{position:static;grid-column:2;width:auto;border-left:0;box-shadow:none}
@media (max-width:640px){body.work-open:has(#work.whole){grid-template-columns:minmax(0,1fr)}#work.whole{position:fixed;width:100vw}}
.chat-at{position:absolute}.chat-at.full{inset:0;z-index:1}.chat-at.shut{visibility:hidden}.chat-at.shut>.chat-win{animation:none}.chat-win{inset:0;background:var(--bg);outline:none;cursor:auto;user-select:text;font-size:14.5px}.chat-at.full>.chat-win{border:0;border-radius:0}.chat-win>.chat{flex:1}.chat-win>.chat>header{padding-right:3rem;background:var(--gloss),var(--c);border-bottom:2px solid var(--ink);color:var(--bar-text);cursor:move;touch-action:none;user-select:none}.chat-at.full>.chat-win>.chat>header{cursor:auto}.chat-win>.chat>header :is(h1,.agent){color:inherit}.chat-win>.chat>header h1{font-weight:800}.chat-win .wk-toggle{display:none}.chat-win .msg.in{max-width:76%}.chat-win .usage-rule span{right:auto;left:0;background:var(--bg)}
.chat-close{position:absolute;right:.6rem;top:.6rem;width:24px;height:24px;padding:0;font-size:16px}
.chat-edge{position:absolute;touch-action:none}.chat-at.full>.chat-edge{display:none}.chat-edge:is(.n,.s){left:8px;right:8px;height:7px;cursor:ns-resize}.chat-edge:is(.e,.w){top:8px;bottom:8px;width:7px;cursor:ew-resize}.chat-edge.n{top:-6px}.chat-edge.s{bottom:-6px}.chat-edge.e{right:-6px}.chat-edge.w{left:-6px}.chat-edge:is(.ne,.nw,.se,.sw){width:14px;height:14px}.chat-edge:is(.ne,.nw){top:-6px}.chat-edge:is(.se,.sw){bottom:-6px}.chat-edge:is(.ne,.se){right:-6px}.chat-edge:is(.nw,.sw){left:-6px}.chat-edge:is(.nw,.se){cursor:nwse-resize}.chat-edge:is(.ne,.sw){cursor:nesw-resize}
/* A tool's window cuts off what is outside it, its edges too. */
.wk-win>.chat-edge{z-index:6}.wk-win>.chat-edge:is(.n,.s){height:5px}.wk-win>.chat-edge:is(.e,.w){width:5px}.wk-win>.chat-edge:is(.n,.ne,.nw){top:0}.wk-win>.chat-edge:is(.s,.se,.sw){bottom:0}.wk-win>.chat-edge:is(.e,.ne,.se){right:0}.wk-win>.chat-edge:is(.w,.nw,.sw){left:0}.wk-win>.chat-edge:is(.nw,.ne){width:8px;height:8px}.wk-desk.far .chat-edge{display:none}
.app-win{inset:0;outline:none;cursor:auto;user-select:text;font-size:14.5px}.app-body{flex:1;min-width:0;min-height:0;display:grid;grid-template:minmax(0,1fr)/minmax(0,1fr);overflow:hidden;background:var(--bg);container-type:inline-size}.app-win .wk-bar{user-select:none}
/* The window is an app's frame. What it opens over itself stays in it: fixed would be fixed to the canvas, which moves. */
.app-body{position:relative}.app-body>.surface{margin:0;max-width:none;padding:.9rem 1rem;overflow:auto;border:0;border-radius:0;box-shadow:none}.app-body>.surface>:first-child{margin-top:0}.wk-win .ui-overlay{position:absolute}.wk-win .ui-dialog{max-width:90%;max-height:90%;box-sizing:border-box}
.made{margin:.75rem 0}
.app-scroll{min-width:0;min-height:0;overflow:auto;overscroll-behavior:contain;padding:1rem 1.25rem 1.5rem}.app-scroll h2{margin:1.5rem 0 .5rem}.app-scroll h2:first-child{margin-top:0}
.wk-sep{flex:none;align-self:center;width:1px;height:18px;margin:0 4px;background:var(--border-strong)}
.win-find{box-sizing:border-box;width:min(34rem,calc(100vw - 28px));max-height:70dvh;margin:16dvh auto auto;padding:0;overflow:hidden;border:1px solid var(--border-strong);border-radius:14px;background:var(--surface);color:var(--text);box-shadow:0 16px 48px #0005}.win-find::backdrop{background:#0003}.win-find>div{display:flex;flex-direction:column;max-height:70dvh}
#work .win-find input{flex:none;width:100%;box-sizing:border-box;padding:.9rem 1.1rem;border:0;border-bottom:1px solid var(--border);border-radius:0;outline:none;box-shadow:none;background:none;color:inherit;font-size:17px}.win-find ul{margin:0;padding:6px;overflow:auto;list-style:none}.win-find p{margin:0;padding:.4rem 1.1rem 1rem;color:var(--muted);font-size:14px}
.win-find li{display:flex;align-items:center;border-radius:8px}.win-find li.on{background:var(--hover)}#work .win-find li button{height:40px;border-radius:8px;font-size:14px}#work .win-find .go{flex:1;min-width:0;display:flex;align-items:center;gap:.65rem;padding:0 .75rem;color:var(--text);text-align:left}.win-find small{color:var(--muted);font-size:12px}#work .win-find .pin{flex:none;padding:0 .75rem;color:var(--muted);font-size:12px}#work .win-find .pin[aria-pressed=true]{color:var(--text);font-weight:600}
.todo-board .todo .item.mine{display:flex;align-items:flex-start;gap:.5rem}
.todo-board .todo .talk{all:unset;flex:1;min-width:0;display:flex;flex-direction:column;gap:.15rem;cursor:pointer}.todo-board .todo .talk:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.todo-board .todo .talk:hover .q{text-decoration:underline}
.todo-board .todo .talk .meta{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;font-size:12px}
.todo-board .todo button.quiet{flex-shrink:0;padding:.125rem .5rem;font-size:12px;color:var(--muted)}`;
/** The Solid app's page: the shared styles and the classic helpers it calls as globals (toast, renderSurface, the browser window), then the bundle. */
const appPage = () => `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Ctext y='13' font-size='13'%3E%F0%9F%A4%96%3C/text%3E%3C/svg%3E"><title>rhobot</title>
<style>${STYLE}${THEME}${CONFIRM_STYLE}#root{display:contents}</style></head>
<body><div id="root"></div><script>${CONFIRM_SCRIPT}${SURFACE_SCRIPT}${BROWSER_SCRIPT}</script><script type="module" src="/app.js"></script></body></html>`;

/** Starts the panel on 127.0.0.1. Every request needs the cookie that the one-time URL (?token=) sets, except that URL itself. */
export async function startPanel(options: { port: number; deps: PanelDeps; token?: string; log?: (message: string) => void; uploadDir?: string; linkPreviews?: LinkPreviewStore; quickReplies?: QuickReplies; feedforward?: Feedforward; readMarks?: ReadMarks; keep?: Keep }): Promise<Panel> {
  const keep = options.keep ?? keepNothing;
  const token = options.token ?? randomBytes(24).toString("base64url");
  // The agent's own browser is logged in too, so it can open the panel, look at it and judge its own UI.
  browserHub.authorize(COOKIE, token);
  const log = options.log ?? ((m) => console.error(m));
  let clientErrors = { minute: 0, count: 0 };
  const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const authorized = (req: IncomingMessage) => {
    const match = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]*)`).exec(req.headers.cookie ?? "");
    return match?.[1] !== undefined && same(match[1], token);
  };
  const send = (res: ServerResponse, status: number, type: string, body: string, headers: Record<string, string> = {}) => res.writeHead(status, { "Content-Type": `${type}; charset=utf-8`, "Cache-Control": "no-store", ...headers }).end(body);
  // Read marks are for the threads read here: a Telegram or Discord conversation is read in its own app, which never tells us.
  const marks = options.readMarks ?? new ReadMarks();
  const counted = new Map<string, { key: string; count: number }>();
  const unreadCounts = (): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const t of options.deps.threads()) {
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
    const forest = threadForest(options.deps.threads().map(row), options.deps.endedThreads().map(row), waiting, dispatches);
    const running = dispatches.filter((d) => d.finishedAt === undefined).map((d) => d.id);
    const main = options.deps.mainThread?.() ?? [];
    const mine = options.deps.userTodos?.() ?? [];
    return JSON.stringify({ ...forest, main, todos, mine, waiting: Object.fromEntries(waiting), unread: unreadCounts(), busy: [...new Set([...options.deps.busy(), ...running, ...(options.deps.codeTasks?.() ?? []).filter((t) => t.running).map((t) => t.threadId)])] });
  };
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
      calls = String(countCalls(await options.deps.toolCalls(id).catch(() => new Map<string, ToolCall[]>())));
    }
    const lastEvent = thread.log[thread.log.length - 1]?.event.id ?? "";
    const asked = askedHere(thread.log, id);
    return JSON.stringify([thread.open, thread.log.length, lastEvent, createHash("sha1").update(JSON.stringify(thread.ui ?? [])).digest("base64url"), busy, options.deps.composing(id), calls, options.deps.requests().filter((r) => r.threadId !== undefined && asked.has(r.threadId)).map((r) => [r.id, ...(r.layers ?? []).map((l) => `${l.sha}${l.held ?? ""}`)]), composerInfo(options.deps, thread), marks.cards(id), (options.deps.codeTasks?.() ?? []).filter((t) => t.threadId === id).map((t) => (t.running ? [t.id, options.deps.codeTaskStamp?.(t.id)] : t.id))]);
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
    const last = options.deps.conversation(s.id)?.log.at(-1)?.event.id ?? "";
    return `${s.running}:${last}:${talk}:${s.running ? countCalls(await options.deps.toolCalls(s.id).catch(() => new Map<string, ToolCall[]>())) : ""}`;
  };
  /** Every tool known, in its place in the toolbox. */
  const toolFiles = (): ToolFile[] => {
    const box = options.deps.toolbox?.();
    const file = (t: { name: string; description?: string }, cli: boolean): ToolFile => ({ path: placeOf(t.name), about: firstSentence(t.description ?? ""), text: t.description ?? "", ...(cli ? { cli: true } : {}) });
    return box === undefined ? [] : [...box.own.map((t) => file(t, t.cli)), ...box.remote.map((t) => file(t, true))];
  };
  const workTurns = async (s: WorkSource) => {
    if (s.kind === "task") return [{ key: "", calls: (await options.deps.codeTaskCalls?.(s.id)) ?? [] }];
    const events = new Map((options.deps.conversation(s.id)?.log ?? []).filter((x) => x.direction === "in").map(({ event }) => [event.id, event]));
    return [...(await options.deps.toolCalls(s.id))].map(([ev, calls]) => {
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
      .map(async (t) => ({ id: t.id, title: t.title, startedAt: t.startedAt, running: t.running, calls: await (options.deps.codeTaskCalls?.(t.id) ?? Promise.resolve([])).catch(() => []) })));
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
      if (!authorized(req)) return void send(res, 401, "text/plain", "unauthorized");
      // The Solid app: one page for every view; it draws the view from the path and fetches its data from /api.
      if (req.method === "GET" && /^\/(?:threads\/[A-Za-z0-9_-]+|status|settings|journal|storybook|news|amp|amp\/T-[A-Za-z0-9-]{1,80}|cc|cc\/rt_[0-9a-f]{12}|todo|scrum|bookmarks|notes|followers)?$/.test(url.pathname)) {
        if (url.pathname === "/threads/new") return void res.writeHead(302, { Location: "/", "Cache-Control": "no-store" }).end();
        return void send(res, 200, "text/html", appPage());
      }
      // Links to the app's former home under /app keep working.
      if (req.method === "GET" && (url.pathname === "/app" || url.pathname.startsWith("/app/"))) {
        return void res.writeHead(302, { Location: url.pathname.slice(4) || "/", "Cache-Control": "no-store" }).end();
      }
      if (req.method === "GET" && url.pathname === "/app.js") {
        const js = await appBundle().catch((error: unknown) => {
          log(`panel: app bundle failed: ${error instanceof Error ? error.stack : String(error)}`);
          return undefined;
        });
        return void (js === undefined ? send(res, 500, "text/plain", "the panel app did not build; see the log") : send(res, 200, "text/javascript", js));
      }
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
        let running = false;
        let beats = 0;
        const tick = async () => {
          if (running) return;
          running = true;
          try {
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
        // The build the page should be running: a deploy restarts the server, the stream reconnects, and a page whose
        // first build differs reloads itself (hot reload without polling).
        void appBuildId(appPage()).then((id) => push("build", JSON.stringify({ id })), (error: unknown) => log(`panel: build id failed: ${error instanceof Error ? error.message : String(error)}`));
        void tick();
        const timer = setInterval(() => void tick(), 1000);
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
          return setInterval(() => void tickPage(), name === "status" || name === "journal" ? 1000 : 4000);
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
        const shown = workEntries(await workTurns(s), s.running, { tool: shortTool, describe: describeCall, view: resultView, hidden: HIDDEN_TOOLS, tools: () => (files ??= toolFiles()), ...(options.deps.notes ? { place: options.deps.notes.place } : {}) }, Number.isFinite(n) && n > 0 ? Math.floor(n) : 120);
        const view: WorkLog = { id: s.id, stamp, running: s.running, ...shown, ...talkIn(s.threadId) };
        return void sendPolled(req, res, JSON.stringify(view));
      }
      const shotPath = /^\/api\/threads\/([A-Za-z0-9_-]+)\/shot$/.exec(url.pathname);
      if (req.method === "GET" && shotPath) {
        const calls = (await options.deps.toolCalls(shotPath[1] as string).catch(() => new Map<string, ToolCall[]>())).get(url.searchParams.get("ev") ?? "");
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
        const raw = await options.deps.toolCalls(id).catch(() => new Map<string, ToolCall[]>());
        const t2 = Date.now();
        // Screenshots stay out of the view (each is hundreds of KB of base64): the page fetches them by URL when shown.
        const tools = new Map([...raw].map(([ev, calls]): [string, ToolCall[]] => [ev, calls.map((c, i) => c.result?.image?.startsWith("data:") ? { ...c, result: { ...c.result, image: `/api/threads/${encodeURIComponent(id)}/shot?ev=${encodeURIComponent(ev)}&i=${i}` } } : c)]));
        // The page asks for the latest stretch (tail entries, default 150); "이전 대화 더 보기" asks again with a bigger tail.
        const tailParam = Number(url.searchParams.get("tail") ?? "150");
        const tail = Number.isFinite(tailParam) && tailParam > 0 ? Math.floor(tailParam) : undefined;
        const marked = thread.open && options.deps.threads().some((t) => t.id === id && t.origin.interface === "WebChat");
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
      if (req.method === "GET" && url.pathname === "/api/page/storybook") {
        return void send(res, 200, "application/json", JSON.stringify({ story: storybook(options.deps.tools?.() ?? [], (name, input) => handoffItem(name, [{ name, input }], false) ?? callsItem(name, [{ name, input }])) }));
      }
      const pagePath = /^\/api\/page\/(status|settings|journal)$/.exec(url.pathname);
      if (req.method === "GET" && pagePath) {
        // Settings alone needs the connections; the rest answer at once instead of waiting on the keychain and Jira.
        const data = pagePath[1] === "settings" ? await connections(options.deps) : pagePath[1] === "status" ? statusPage(options.deps) : { records: options.deps.journal(100).map((r) => JSON.stringify(r)) };
        return void sendPolled(req, res, JSON.stringify(data));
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
      if (req.method === "POST" && ["/api/jira/login", "/api/jira/site", "/api/mcp/login","/api/gemini-app/login", "/api/gemini-app/complete", "/api/chat/send", "/api/requests/answer", "/api/requests/close", "/api/todos/done", "/api/note", "/api/threads/close", "/api/threads/read", "/api/cards/seen", "/api/ui/action", "/api/ui/edit","/api/deploy/decide", "/api/git/push"].includes(url.pathname)) {
        // A cross-site form cannot send JSON; the cookie is SameSite=Strict besides.
        if (!(req.headers["content-type"] ?? "").startsWith("application/json")) return void send(res, 415, "text/plain", "send application/json");
        const body = await readJson(req, url.pathname === "/api/chat/send" ? MAX_UPLOAD : MAX_BODY);
        const ok = (extra: object = {}) => send(res, 200, "application/json", JSON.stringify({ ok: true, ...extra }));
        try {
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
            return void ok({ threadId: await options.deps.chatSend(to, text, agent, todo) });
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
            if (!options.deps.threads().some((t) => t.id === id)) return void send(res, 409, "text/plain", `thread ${id} is not open`);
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
