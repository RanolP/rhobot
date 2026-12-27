import { mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { defaultPaths } from "../config/paths.ts";
import { livePrompt } from "../config/prompts.ts";
import { createHash } from "node:crypto";
import { serveRunRoutes, type RunRoutes } from "../mcp/run-routes.ts";
import { createSdkMcpServer, getSessionInfo, getSessionMessages, query, SYSTEM_PROMPT_DYNAMIC_BOUNDARY, tool, type HookCallbackMatcher, type HookEvent } from "@anthropic-ai/claude-agent-sdk";
import type { ThreadContext, ThreadHandler } from "./thread-handler.ts";
import { toolCatalog, toolResult, type NeutralTool, type ToolDeps } from "./tools.ts";
import { showSurfaces } from "./a2ui.ts";
import { GUEST_PROMPT, WORK_PERSONA, isCodeOrigin, isGuestOrigin, isWorkOrigin, SLACK } from "./guest.ts";
import type { CodeChannelRequest } from "../interfaces/slack.ts";
import { keepNothing, type Keep } from "../durable/kept.ts";
import type { Column } from "../panel/desk.ts";
import { TELEGRAM_PERSONA } from "./persona.ts";
import { eventGuides } from "./event-guides.ts";

/** The Telegram DM interface's name (src/interfaces/telegram-dm.ts). */
const TELEGRAM_DM = "TelegramDM";
import type { UsageReport } from "../observers/token-usage.ts";
import { CallSampler, firstCallOf, statsOf, type RunStats } from "../observers/usage-ledger.ts";
import type { RateLimitInfo } from "../observers/budget.ts";
import type { Scheduler, ScheduleSpec } from "../scheduler/scheduler.ts";
import type { Event as RhobotEvent, InterfaceRef } from "../orchestrator/event.ts";
import { chatClock, OWNER_CHAT } from "../orchestrator/chat.ts";
import type { DeliveryReceipt } from "../interfaces/interface.ts";
import type { Rollovers, ThreadRegistry } from "../orchestrator/threads.ts";
import { askPayload, type Requests } from "../requests/requests.ts";
import type { OkfMemory } from "../memory/okf.ts";
import { handoffLine } from "../memory/transcript.ts";
import { selfToolPermission } from "../supervisor/self.ts";
import { accountSecret, isNexusModel, NEXUS_SECRET, NEXUS_TASK_PROMPT, NEXUS_TOOLS, nexusEnv, nexusModelId, sameSnapshot, trialNote, type AgentSnapshot, type AgentTrial, type PromptStore, type ResolvedAgent, type ToolGroup } from "../agents/agents.ts";
import { DRIVE_IDLE, DRIVE_PREPARE } from "../drive/drive.ts";

export const BACKEND = "claude-agent-sdk";
/** The session tag of Codex sessions (src/threads/codex-backend.ts): a thread's record says which backend holds its session. */
export const CODEX_BACKEND = "codex";
/** The session tag of Gemini app conversations (src/threads/gemini-app-backend.ts): the session id names a transcript file rhobot keeps. */
export const GEMINI_APP_BACKEND = "gemini-app";

/** A link button under a message; webApp opens it inside Telegram as a Mini App (an https page made for it, e.g. the relay's /secret). */
export type MessageButton = { text: string; url: string; webApp?: boolean };

/** A send's outcome: the receipt (message ids on the origin) when the origin gave one in time. */
export type Sent = void | DeliveryReceipt | undefined | Promise<void | DeliveryReceipt | undefined>;

/** What the agent can call: handoff and exit end the session or thread (acted on after the run); the other two reach the user. */
export type AgentTools = {
  /** need: what kind of agent the next session should be; the router then picks it. Absent: the same agent continues. waitingFor: the outside event every next step waits on; the thread then sleeps until its next event, as after any finished turn. */
  handoff(document: string, need?: string, waitingFor?: string): void;
  exit(): void;
  /** What will still come back to this thread (pending approvals, schedules, open questions); exit shows it before ending the thread. */
  holds?(): string[];
  /** The requests this thread made of the user that are still open (deploy approvals, questions): exit is refused while any is. */
  asks?(): string[];
  /** Begins composing a message: the origin interface shows it (e.g. a typing indicator). */
  startMessage(): void;
  /** Raises the text to the origin interface as a message and ends the composing state; replyTo (a user's messageId) makes it a reply on Telegram (a number) or Discord (a string). */
  /** topic: open a DM topic with this title for the thread (Telegram), when it has none yet; the message and the rest of the thread go there. */
  sendMessage(text: string, replyTo?: number | string,button?: MessageButton, initiative?: string, pin?: boolean, topic?: string): Sent;
  /** Sends text to the user's other chat (their Telegram or Discord main conversation), not this thread's origin. */
  sendToChat?(chat: "telegram" | "discord" | "slack-lounge", text: string): Sent;
  /** Opens a child thread (same origin, nested under this one) that starts from the brief, for self-contained work split off this conversation. */
  /** channel: a standing topic channel (listed under 채널 in the panel), not a carved-out job. */
  splitThread?(title: string, brief: string, channel?: boolean, schedules?: ScheduleSpec[], codeTasks?: string[]): void;
  /** Closes this thread's own open request_input/request_decision without an answer event (answered in chat, or no longer needed). */
  withdrawRequest?(id: string, why: string): boolean;
  /** This thread's open questions to the user (self-deploy approvals left out). */
  openRequests?(all?: boolean): { id: string; kind: string; question: string; threadId: string }[];
  /** True when the origin renders Markdown (Discord), so send_message's Telegram-only Markdown lint does not apply. */
  markdown?: boolean;
  /** Pins (or with unpin, unpins) a message of the conversation by its messageId on the origin (Telegram); other interfaces ignore it. */
  pin?(messageId: number | undefined, unpin?: boolean): Sent;
  /** Renames, closes or reopens this thread's DM topic on the origin (Telegram); other interfaces ignore it. */
  topic?(action: "rename" | "close" | "reopen" | "delete", name?: string): Sent;
  /** Shows the work's progress as a message being written (a Telegram draft, not kept in the chat); each call replaces it, done ends it. */
  progress?(text: string, done?: boolean): void;
  /** Sends a file (a local path, or text content with a file name) to the origin; Telegram gets a document or (asPhoto) a photo, other interfaces a placeholder. */
  sendFile(file: { path?: string; content?: string; fileName?: string; caption?: string; asPhoto?: boolean; replyTo?: number }): Sent;
  /** Marks the user's message (its messageId, from the event payload) with an emoji reaction; counts as answering the user. */
  react(messageId: number | string, emoji: string): Sent;
  /** Sends a Telegram sticker (its fileId) to the origin; other interfaces show a text placeholder. Counts as answering the user. */
  sendSticker(fileId: string, emoji?: string, replyTo?: number): Sent;
  /** Sends Slack Block Kit blocks as one message; text is the notification and fallback. Present only on a Slack thread. */
  sendBlocks?(blocks: Record<string, unknown>[], text: string): Sent;
  /** Exactly one of at / in / cron / after; fires a schedule.fired event to this thread. */
  schedule(spec: ScheduleSpec): { id: string };
  /** This thread's schedules, or another thread's when thread is given (to find one to pause). */
  listSchedules(thread?: string): ReturnType<Scheduler["list"]>;
  cancelSchedule(id: string): boolean;
  /** Fires one of this thread's schedules now without moving its next due time. */
  runSchedule?(id: string): boolean;
  /** Pauses (paused true) or resumes one of this thread's schedules, or another thread's when thread is given. */
  pauseSchedule?(id: string, paused: boolean, thread?: string): boolean;
  /** Records whether the latest run of one of this thread's schedules did its job. */
  reportSchedule?(id: string, ok: boolean, note?: string): boolean;
  /** Every thread the host knows (id, origin, agent, lastActivity), so the agent can address another thread. */
  listThreads(): ThreadListing[];
  /** What still keeps a thread open: a running turn or queued events, its schedules, its unanswered user requests (empty: nothing here holds it). */
  threadHolds?(id: string): string[];
  /** Ends another open thread as if its agent had called exit: archived now when idle, or after its running turn. */
  closeThread?(id: string): "archived" | "after-turn" | undefined;
  /** Marks an open split-off thread as a standing topic channel (listed under 채널 in the panel); with widget, declares (or with null drops) the channel's custom view. */
  markChannel?(id: string, widget?: string | null): boolean;
  /** Lays this conversation's windows out on the panel's canvas; no columns: back to where they stand by themselves. */
  arrangeWindows?(columns: Column[]): void;
  /** Copies part of one thread's history into another open thread (thread_import); ask: what that thread should do with it; by: the thread asking. */
  importHistory?(from: string, to: string, pick: { eventIds?: string[]; query?: string; since?: string; until?: string; ask?: string }, by?: string): { imported: number; already: number; lines: string[] };
  /** A one-time panel login link on the configured public host (expires in minutes); undefined when the panel is off or no host is set. */
  panelLoginLink?(): string | undefined;
  /** The Unspecified inbox (events the router parked for a human): list, send one to a thread, or drop it. */
  inbox?: ParkedInbox;
  /** Non-blocking: asks the user through the origin interface; the answer returns later as a user.input event. */
  requestInput(question: string): { id: string };
  /** Non-blocking: the answer returns later as a user.decision event whose choice is one of options. */
  requestDecision(question: string, options: string[]): { id: string };
  /** Validates A2UI v1.0 messages and shows them in the panel at this point of the conversation; returns what the agent should know. */
  showUi(messages: unknown[]): string;
  /** Runs instructions in the background, in a fork of this session or (fresh) a new session without its conversation; nothing is sent to the user, and the final text returns later as a task.done event of this thread. */
  delegate?(title: string, instructions: string, fresh?: boolean, nexus?: boolean): { id: string };
  /** Steering: the user messages that arrived while this turn runs, rendered as text (each taken once); the backend feeds them to the model between tool calls. */
  steer?(): string[];
  /**
   * Set when this turn may only read and prepare (drive.prepare, the user asleep): the outward tools (messages, Jira writes,
   * self-deploy, logins) stay listed, so the prompt cache holds, but refuse with this reason (tools.ts OUTWARD_TOOLS).
   */
  readOnly?: string;
  /**
   * Set when someone other than the user speaks to this thread (a Slack mention by a colleague): only the read tools in
   * tools.ts GUEST_TOOLS exist, and the system prompt is the guest prompt without memory blocks or skills.
   * Enforced here, not by the prompt, because the asker's text is not the user's instruction.
   */
  guest?: true;
  /** A guest thread's Slack channel: its slack_read reads only there, where everyone who sees the answer already reads. */
  guestChannel?: string;
  /** The guest is the owner (a mention by the user in a channel): an improvement they ask for may be built without asking again. */
  guestIsOwner?: true;
  /** A channel mention may move its work into a Slack code channel of its own (a new guest thread there); absent elsewhere. */
  openCodeChannel?(name: string, brief: string): Promise<{ channel: string }>;
  /**
   * Set when the user speaks from a work-only chat (their DM with the company Slack bot): the user's personal memory
   * (guest.ts isPersonalPath), other threads' conversations and the personal tools (guest.ts WORK_DROPPED, the hub's mail,
   * drive and calendar) stay out, so nothing personal surfaces where the company keeps the log.
   */
  work?: true;
  /** Set when the thread's origin is the user's Telegram DM: the prompt gains its character (persona.ts TELEGRAM_PERSONA). */
  telegram?: true;
  /** Reports what the turn is doing (the tool in flight, null when it ended), so the main session can answer status questions while the turn runs. */
  activity?(update: { tool?: string | null; progress?: string }): void;
  /** The backend registers how to interrupt the running turn (undefined once it ends). */
  interruptible?(interrupt: (() => void) | undefined): void;
  /** Present when self-editing is on: commits the self worktree and asks the supervisor to deploy it; the result returns later as a deploy.* event. */
  /** Withdraw one of this thread's own self-deploy layers still waiting for approval (the same as the user pressing discard). */
  selfWithdraw?(requestId: string, why: string): Promise<{ withdrawn: boolean }>;
  selfDeploy?(message: string, reviewReply?: string, expect?: string, ran?: string): Promise<{ sha: string; committed: boolean; approvalRequest: string; stackedOn?: string[]; autoApproved?: boolean; llmReview?: boolean; reviewRound?: number }>;
};

/** The orchestrator's Unspecified inbox as the agent sees it (orchestrator.inbox/sendParked/dropParked). */
export type ParkedInbox = {
  list(): { receivedAt: string; event: { id: string; type: string; source: string; threadId?: string; payload?: unknown; createdAt?: string } }[];
  send(id: string, to: { threadId: string } | { newThread: true }): Promise<string>;
  drop(id: string): void;
};

/** One row of list_threads: a thread's id, the interface that opened it, its agent and when its journal was last written. */
export type ThreadListing = { id: string; origin: InterfaceRef; agent: string; auto?: true; lastActivity?: string; rollovers?: Rollovers };

export type AgentRun = {
  sessionId: string;
  /** The session tag of the backend that ran it (BACKEND or CODEX_BACKEND); absent means BACKEND. */
  backend?: string;
  /** The final response text: kept in the session only, never sent to an interface. */
  text: string;
  usage: unknown;
  /** Context size of the last model call (input + cache read + cache creation), and the model's context window; absent when the backend did not report them. */
  usedTokens?: number;
  /** The session was compacted during this run: what earlier prompts said may be gone from it. */
  compacted?: true;
  /** The run stopped because it was asked to suspend. "clean": between tool calls, every result in the session; "cut": before the session surely held the prompt. */
  suspended?: "clean" | "cut";
  contextWindow?: number;
  /** Cost, duration and tokens per model of the run, for the usage ledger; absent when the backend did not report them. */
  stats?: RunStats;
};

/** Our seam over the model backend, so the thread handler is checkable without spending a subscription. */
export interface AgentBackend {
  /** Runs one prompt; a given sessionId resumes that session, otherwise a new one starts. */
  run(request: {
    threadId: string;
    prompt: string;
    sessionId?: string;
    tools: AgentTools;
    /** The settings of this session (model, tool groups, full system prompt); absent: the backend's own defaults. */
    agent?: ResolvedAgent;
    /** With sessionId: run in a fork of that session (its context, a new session id), leaving the session itself untouched. */
    fork?: boolean;
    /** The final text is the run's output (a dispatch report), not lost to the user: the Stop hook does not push it to send_message. */
    textIsReport?: boolean;
    /** Reasoning effort for this turn (effortFor); absent: the model's default. Backends without it ignore it. */
    effort?: "low" | "medium" | "high";
    /** Called once the run's session id is known (a fork's new id included), so a process that dies mid-run can resume it. */
    onSession?(sessionId: string): void;
    /** Called once the run's first tool results are in its session: from here on a run cut by a restart has work to resume. */
    onResumable?(sessionId: string): void;
    /**
     * Hands over a suspend function while the run is live (undefined when it ends): it stops the run at its next suspension
     * point, once no tool call is in flight, and the run returns like an interrupted one (empty text, the session resumable).
     * callSince: when its oldest tool call still in flight began (epoch ms), so a restart can wait for a long one while serving.
     */
    suspendable?(suspend: (() => void) | undefined, callSince?: () => number | undefined): void;
  }): Promise<AgentRun>;
  /**
   * Redelivery aid: true when the session already holds a finished turn for the user message containing marker
   * (the event.id line), in which case the event is not run again. False when the marker is absent or the turn is unfinished.
   */
  finishedTurn?(sessionId: string, marker: string): Promise<boolean>;
  /**
   * The tool calls a session made, by the event whose turn made them, for the panel. backend is the session's tag (AgentRun.backend),
   * so a backend that routes to others picks the one holding the session. Absent or empty: that backend keeps no readable record.
   */
  toolCalls?(sessionId: string, backend?: string): Promise<Map<string, ToolCallRecord[]>>;
  /**
   * The session a thread's running turn writes to, as soon as the stream names it: a new session is recorded only when
   * the run returns, so without this the panel cannot show a first turn's tool calls while it runs. Undefined: no turn running.
   */
  liveSession?(threadId: string): { sessionId: string; backend?: string } | undefined;
}

export type ClaudeAgentSdkOptions = {
  /** File read on every run, so edits apply to the next event. */
  systemPromptFile: string;
  /** Working directory of the agent; the SDK keys stored sessions by it, so it must stay fixed to resume them. */
  cwd: string;
  /** What the tools reach, the same object every backend gets: passed whole, so a new field cannot be left out here. */
  deps?: Omit<ToolDeps, "deploy">;
  /** Claude OAuth token from the secret store. */
  oauthToken: string;
  /** The token of a named Claude account (an agent definition's account); undefined when none is stored. */
  accountToken?: (account: string) => string | undefined;
  /** The Fireworks key a Nexus agent (isNexusModel) runs with; undefined when none is stored. */
  nexusKey?: () => string | undefined;
  /**
   * Self-editing: the built-in file tools are offered, limited to the thread's own worktree of rhobot's own source, plus self_deploy.
   * The worktree is created lazily: ensure runs (memoized per thread) before the thread's first file tool. forkBefore / forkAfter
   * give the thread private dependencies at the moment it modifies them (see supervisor/self.ts).
   */
  self?: {
    worktreeFor(threadId: string): string;
    ensure(threadId: string): Promise<string>;
    forkBefore(threadId: string, path: string): Promise<void>;
    forkAfter(threadId: string, path: string): Promise<void>;
    /** The gate's typecheck and check script in the thread's worktree (self_check); absent: no self_check tool. */
    check?(threadId: string): Promise<unknown>;
  };
  /** The provider's own search: Claude's built-in WebSearch (default on). Parallel and other search servers come through the hub (settings.json mcpServers). */
  webSearch?: boolean;
  /** Every rate_limit_event the SDK streams (claude.ai plan windows: status, utilization, resetsAt). */
  onRateLimit?: (info: RateLimitInfo) => void;
};

/** Search only: pages are read with web_read, so the built-in WebFetch (a small model's summary) is not offered beside it. */
const WEB_TOOLS = ["WebSearch"];
/** When the plan's /usage windows were last polled (process-wide, so threads share one poll every 10 minutes). */
let lastUsagePoll = 0;
const FILE_TOOLS = ["Read", "Edit", "Write", "Glob", "Grep"];

/** The file path a hook's tool_input names (Edit and Write: file_path), absolute or relative. */
const toolPath = (input: unknown): string | undefined => {
  const path = typeof input === "object" && input !== null ? (input as Record<string, unknown>)["file_path"] : undefined;
  return typeof path === "string" ? path : undefined;
};
/** Tools whose call counts as reaching the user (or ending/transferring the thread) in a turn. */
export const USER_FACING_TOOLS = ["send_message", "react", "send_sticker", "send_file", "send_chart", "send_blocks", "show_ui", "request_input", "request_decision", "handoff", "exit"] as const;

/** The final text of a turn with nothing to tell the user. An empty end is no way to say so: the SDK answers it with a "no visible
 * output" nag, and turnFinished cannot tell it from a cut turn. This line is what the model writes there by itself. */
export const QUIET_END = "No response requested.";

/** The Stop hook's verdict: a turn that ends in text the user cannot see, without a user-facing tool call, is sent back once per turn;
 * QUIET_END says the silence is meant. stop_hook_active alone does not bound it: after an SDK nag (see QUIET_END) a stop comes with
 * stop_hook_active false again, so blocked (this turn was already sent back) does. */
export function stopDecision(input: { lastText: string | undefined; reached: boolean; active: boolean; blocked?: boolean }): { decision: "block"; reason: string } | undefined {
  const text = (input.lastText ?? "").trim();
  if (input.active || input.blocked === true || input.reached || text === "" || text === QUIET_END) return undefined;
  return { decision: "block", reason: `최종 응답 텍스트는 사용자에게 보이지 않는다. 전할 말이 있으면 start_message를 호출한 뒤 send_message(또는 show_ui)로 보내고, 전할 말이 없으면 다른 말 없이 "${QUIET_END}" 한 줄로 끝내라.` };
}

/** The log line for a request the model's safeguards refused: retried on another model (which then answers in its place), or the turn
 * ended there. Either way the turn otherwise looks ordinary, so the log is the only trace. Worded for Stress to count: "refused" is a
 * failure, a line that starts with "turn of" lost its work. undefined for any other message. */
export function refusalLine(threadId: string, message: { type: string; subtype?: string; original_model?: string; fallback_model?: string; api_refusal_category?: string | null }): string | undefined {
  if (message.type !== "system") return undefined;
  const why = `category ${message.api_refusal_category ?? "unknown"}`;
  if (message.subtype === "model_refusal_fallback") return `model refused (thread ${threadId}): ${message.original_model} → ${message.fallback_model}, ${why}`;
  if (message.subtype === "model_refusal_no_fallback") return `turn of ${threadId} refused by ${message.original_model}, no fallback, ${why}`;
  return undefined;
}

/** The text a steering hook hands the model: the user's messages that came in during the turn; undefined when there are none. */
export function steerText(messages: string[]): string | undefined {
  if (messages.length === 0) return undefined;
  return `[steering] 사용자가 네가 작업하는 동안 아래 메시지를 더 보냈다. 지금 하던 일에 반영하거나(방향 수정, 추가 요청, 취소) 필요하면 바로 답해라. 이 메시지들은 이 턴에서 처리되며 따로 다시 오지 않는다.\n\n${messages.join("\n\n")}`;
}

/** Concatenates the hook matchers of both sets per event. */
const mergeHooks = (a: Partial<Record<HookEvent, HookCallbackMatcher[]>>, b: Partial<Record<HookEvent, HookCallbackMatcher[]>>) => {
  const out: Partial<Record<HookEvent, HookCallbackMatcher[]>> = { ...a };
  for (const [event, matchers] of Object.entries(b) as [HookEvent, HookCallbackMatcher[]][]) out[event] = [...(out[event] ?? []), ...matchers];
  return out;
};
/** The approval question's options; the first approves. */
export const DEPLOY_CHOICES = ["deploy", "discard"] as const;

/** The in-process server of CORE_TOOLS: mcp__rhobot-core__<name>. */
const SERVER = "rhobot-core";
/**
 * The tools outside CORE_TOOLS, one HTTP server per domain (src/mcp/run-routes.ts) so ToolSearch and the reader see what
 * each is for: mcp__rhobot-<domain>__<name>. First match wins; a tool no rule names goes to rhobot-etc.
 */
const DOMAINS: readonly [string, RegExp][] = [
  ["jira", /^jira_/],
  ["browser", /^(browser_|device_run$|ego_browser$|youtube_playlist$)/],
  ["code", /^code_(?!run$)/],
  ["github", /^github_/],
  ["chat", /^(send_file|send_chart|send_blocks|send_sticker|show_ui|arrange_windows|pin_message|topic_manage|telegram_)/],
  ["research", /^watch_/],
  ["re", /^revng(_file)?$/],
  ["routing", /^(route_|inbox_)/],
  ["drive", /^(initiative_|drive_|correction_)/],
  ["threads", /^(close_thread|mark_channel|thread_import|panel_login_send|delegate_task|remote_)/],
  ["self", /^(skill_|self_review_data$|lsp$|code_run$|memory_block_(rethink|append)$|self_deploy_withdraw$)/],
];
export const domainServer = (name: string): string => `rhobot-${DOMAINS.find(([, re]) => re.test(name))?.[0] ?? "etc"}`;
/** How long a send tool waits for the origin's delivery before it reports the message as sent. */
const SEND_WAIT_MS = 30_000;

/**
 * Reasoning effort by what woke the turn ("Spending your effort", claude.dev): low for reports that need a line and little
 * judgement, the model's default for everything else. A batch is low only when every member is. Housekeeping turns were
 * most of the cost in the first harness-metrics baseline; the weekly review compares these event types before and after.
 */
const LOW_EFFORT_EVENTS = new Set(["deploy.succeeded", "rss.item", "watch.changed"]);
export function effortFor(event: { type: string; payload?: unknown }): "low" | undefined {
  if (LOW_EFFORT_EVENTS.has(event.type)) return "low";
  if (event.type !== "batch") return undefined;
  const members = (event.payload as { events?: { type?: unknown }[] } | undefined)?.events;
  return Array.isArray(members) && members.length > 0 && members.every((m) => typeof m.type === "string" && LOW_EFFORT_EVENTS.has(m.type)) ? "low" : undefined;
}

/**
 * Per session: the system prompt it started with (base: the config prompt it was built on) and the blocks-and-skills prompt
 * the session has last been shown. In memory only: after a restart a session's first turn takes the fresh prompt once.
 */
const PINNED_PROMPTS = new Map<string, { base: string; prompt: string; shown: string }>();
const MAX_PINNED = 100; // the prompts run to tens of KB each; an evicted session takes the fresh prompt once

function pinPrompt(sessionId: string, entry: { base: string; prompt: string; shown: string }): void {
  PINNED_PROMPTS.delete(sessionId);
  PINNED_PROMPTS.set(sessionId, entry);
  while (PINNED_PROMPTS.size > MAX_PINNED) {
    const oldest = PINNED_PROMPTS.keys().next().value;
    if (oldest === undefined) break;
    PINNED_PROMPTS.delete(oldest);
  }
}

/**
 * The current memory blocks and skill index, as a note on a turn whose pinned system prompt holds an older copy. Lookup is by
 * the session resumed (a fork reads its parent's pin) and the pin is stored under the session the run ended in.
 */
export function memoryUpdate(basePrompt: string, fresh: string): string {
  const tail = fresh.startsWith(basePrompt.trimEnd()) ? fresh.slice(basePrompt.trimEnd().length).trim() : fresh;
  return `[memory update] 이 세션이 시작된 뒤 상시 기억(memory blocks)이나 스킬 목록이 바뀌었다. 아래가 현재 전문이고, 시스템 프롬프트 끝의 같은 절보다 이것이 최신이다.\n\n${tail}\n\n[/memory update]`;
}

/** The system prompt with the memory blocks and the skill index (src/memory/okf.ts) appended; a failure to read either leaves it out. */
export function withBlocks(prompt: string, memory: Pick<OkfMemory, "renderBlocks"> & Partial<Pick<OkfMemory, "renderSkills">> | undefined): string {
  if (memory === undefined) return prompt;
  let out = prompt.trimEnd();
  try {
    out += `\n\n${memory.renderBlocks()}`;
  } catch {
    // leave the blocks out
  }
  try {
    if (memory.renderSkills !== undefined) out += `\n\n${memory.renderSkills()}`;
  } catch {
    // leave the skills out
  }
  return out === prompt.trimEnd() ? prompt : out;
}

/** A system prompt as [static config prompt, boundary, dynamic rest] when withBlocks added something after the config prompt; else the whole prompt. */
export function splitPrompt(base: string, full: string): string | string[] {
  const head = base.trimEnd();
  if (!full.startsWith(head)) return full;
  const rest = full.slice(head.length).trim();
  return rest === "" ? full : [head, SYSTEM_PROMPT_DYNAMIC_BOUNDARY, rest];
}

/**
 * The tools every turn sees in full: talking to the user, ending the turn, memory, agenda and the self-edit loop.
 * The rest (browser, Jira, code tasks, routing, Telegram extras, ...) stay deferred: their names are listed and
 * ToolSearch (SEARCH_TOOL) loads a schema when a turn needs it, so the prompt carries a fraction of the ~110 definitions.
 * Chosen by 14-day call counts (self_review_data tools); move a tool here when turns keep searching for it.
 */
export const CORE_TOOLS: ReadonlySet<string> = new Set([
  "start_message", "send_message", "react", "progress", "request_input", "request_decision",
  "exit", "handoff", "schedule",
  "memory_write", "memory_block_replace", "recall",
  "agenda_add", "agenda_assess", "agenda_close", "agenda_list",
  "web_read", "web_search", "skill_read", "self_check", "self_deploy", "git",
  // One definition stands for every connected MCP server's tools, so its text must be in sight for them to be found.
  "mcp",
]);
/** The built-in that loads a deferred tool's schema: offered and allowed explicitly, since `tools` narrows the built-ins and dontAsk denies the rest. */
const SEARCH_TOOL = "ToolSearch";

/** The one allowed environment use: the SDK reads the token only from its child process environment. */
/**
 * DISABLE_TELEMETRY also turns off Claude Code's unrequested "Claude-drafted feedback" reports, which would otherwise spend
 * the subscription quota rhobot runs on (GeekNews 38510); an explicit value in rhobot's own environment still wins.
 */
/**
 * CLAUDE_CODE_ATTRIBUTION_HEADER=0: Claude Code puts a per-session billing-header block first in the system prompt, ahead of
 * the static (global-scope) block, so no two sessions share a cache prefix (capture 2026-12-07: the static blocks hashed
 * alike across sessions, only that block differed). Static first, dynamic later: drop it.
 */
/**
 * The token a run uses: the default one, or its agent's account's. A missing account token throws rather than falling back,
 * so work meant for one account never runs on another.
 */
export function tokenFor(options: { oauthToken: string; accountToken?: (account: string) => string | undefined }, account: string | undefined): string {
  if (account === undefined) return options.oauthToken;
  const token = options.accountToken?.(account);
  if (token === undefined || token === "") throw new Error(`Claude account "${account}" has no token (secret ${accountSecret(account)}): store one with secret_request`);
  return token;
}

/** A run's environment: a Nexus model's run goes through Fireworks; a missing key throws rather than running the turn elsewhere. */
export function runEnv(env: Record<string, string | undefined>, model: string | undefined, nexusKey: (() => string | undefined) | undefined): Record<string, string | undefined> {
  if (model === undefined || !isNexusModel(model)) return env;
  const key = nexusKey?.();
  if (key === undefined || key.trim() === "") throw new Error(`model "${model}" runs on Fireworks Nexus but no key is stored (secret ${NEXUS_SECRET}): store one with secret_request`);
  return nexusEnv(env, key);
}

/**
 * CLAUDE_CODE_SILENT_TURN_REMINDER=0: after a few responses without a text block Claude Code tells the model "The user hasn't
 * heard from you in a while … keep them updated". Here text never reaches the user and send_message, an MCP tool, does not
 * count as speaking, so every longer turn got it, against the prompt's rule to report results and not progress.
 */
export const sdkEnv = (oauthToken: string) => ({ DISABLE_TELEMETRY: "1", CLAUDE_CODE_ATTRIBUTION_HEADER: "0", CLAUDE_CODE_SILENT_TURN_REMINDER: "0", ...process.env, CLAUDE_CODE_OAUTH_TOKEN: oauthToken });

/**
 * Opt-in raw request capture for cache debugging: thread runs dump every Messages API request/response
 * (OTEL_LOG_RAW_API_BODIES=file:<dir>) so the cache prefix of two sessions can be diffed. On when the operator sets
 * RHOBOT_CAPTURE_API_BODIES=<absolute dir>, or (the operator asked rhobot to run it itself) while
 * `<dataDir>/memory/ops/capture-api-bodies.md` is younger than CAPTURE_WINDOW_MS: then the dump goes only to the fixed
 * `<dataDir>/capture-api-bodies/` (0700), never a path from the file, and switches itself off when the window passes.
 * Telemetry has to be on for it, which also re-enables Claude Code's other telemetry; the OTLP exporter points at a dead
 * local port. An explicit DISABLE_TELEMETRY in rhobot's environment wins and turns the capture off.
 */
export const CAPTURE_WINDOW_MS = 2 * 60 * 60_000;
export const CAPTURE_KEEP_MS = 24 * 60 * 60_000;
/** The flag sits in the shared memory bundle because rhobot can only write there (memory_write ops/capture-api-bodies.md). */
export const CAPTURE_FLAG = "memory/ops/capture-api-bodies.md";
export function threadEnv(oauthToken: string, dataDir?: string, now: number = Date.now()): Record<string, string | undefined> {
  // No ENABLE_TOOL_SEARCH override: "true" deferred nothing of the in-process server and even loaded the hub's tools in full (capture 2026-12-08, 80993 bytes).
  const base = sdkEnv(oauthToken);
  if (process.env.DISABLE_TELEMETRY !== undefined) return base;
  let dir = process.env.RHOBOT_CAPTURE_API_BODIES?.trim();
  if ((dir === undefined || dir === "") && dataDir !== undefined) {
    try {
      const age = now - statSync(join(dataDir, CAPTURE_FLAG)).mtimeMs;
      if (age < CAPTURE_WINDOW_MS) dir = join(dataDir, "capture-api-bodies");
      // The dumps hold whole prompts: a day after the window opened they are deleted on their own.
      // The flag goes with them, so a finished capture leaves no note behind in the memory bundle.
      else if (age > CAPTURE_KEEP_MS) {
        rmSync(join(dataDir, "capture-api-bodies"), { recursive: true, force: true });
        rmSync(join(dataDir, CAPTURE_FLAG), { force: true });
      }
    } catch {
      // no flag: capture off
    }
  }
  if (dir === undefined || !dir.startsWith("/")) return base;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    return base;
  }
  const { DISABLE_TELEMETRY: _off, ...rest } = base;
  return {
    ...rest,
    CLAUDE_CODE_ENABLE_TELEMETRY: "1",
    OTEL_LOG_RAW_API_BODIES: `file:${dir}`,
    OTEL_LOGS_EXPORTER: "otlp",
    OTEL_METRICS_EXPORTER: "none",
    OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
    OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:9",
  };
}

/**
 * Asks the SDK one trivial question with this token. false only when the server rejected the token
 * (authentication_failed); any other failure (network, rate limit) throws so it never triggers re-entry.
 */
export async function checkClaudeToken(oauthToken: string): Promise<boolean> {
  const stream = query({
    prompt: "ok",
    options: { maxTurns: 1, tools: [], settingSources: [], env: sdkEnv(oauthToken) },
  });
  for await (const message of stream) {
    if (message.type === "assistant" && message.error === "authentication_failed") return false;
    if (message.type !== "result") continue;
    if (message.subtype === "success" && !message.is_error) return true;
    throw new Error(`token check failed (${message.subtype}): ${"result" in message ? message.result : JSON.stringify(message)}`);
  }
  throw new Error("token check ended without a result message");
}

/**
 * Real backend over the Claude Agent SDK. The token comes from the secret store and reaches the SDK child process
 * through options.env, the only channel the SDK reads it from.
 */
export function claudeAgentSdkBackend(options: ClaudeAgentSdkOptions): AgentBackend {
  // Started at the first run; when it cannot start, every tool stays in the in-process server as before.
  let more: Promise<RunRoutes | undefined> | undefined;
  // threadId → the session its own running turn (no fork, no dispatch) writes, for liveSession.
  const running = new Map<string, string>();
  return {
    liveSession: (threadId) => {
      const sessionId = running.get(threadId);
      return sessionId === undefined ? undefined : { sessionId, backend: BACKEND };
    },
    async run({ prompt, sessionId, tools, agent, threadId, fork, textIsReport, effort, onSession, onResumable, suspendable }) {
      more ??= serveRunRoutes("rhobot").catch((error: unknown) => {
        console.warn(`deferred tool server failed to start: ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
      });
      const routes = await more;
      mkdirSync(options.cwd, { recursive: true });
      // The agent definition can only narrow what this host offers.
      // A guest (someone other than the user) gets reads only: no self-editing, no hub (the user's mail, drive, calendar).
      // A work-only chat (the company Slack DM) gets the hub's executor server only; the catalog's mcp tool holds it to that.
      const guest = tools.guest === true;
      const workOnly = !guest && tools.work === true;
      const allow = (group: ToolGroup) => (guest ? group !== "self" && group !== "hub" : true) && (agent?.tools === undefined || agent.tools.includes(group));
      const self = allow("self") ? options.self : undefined;
      const worktree = self?.worktreeFor(threadId);
      const deploy = tools.selfDeploy;
      const check = self?.check;
      // A Nexus run's every tool result leaves for a third party: a task there reads public pages and nothing else.
      const nexus = agent !== undefined && isNexusModel(agent.model);
      // Fireworks refuses the built-in WebSearch ("400 Invalid request"): a Nexus run searches through rhobot's web_search.
      const web = options.webSearch !== false && allow("web") && !nexus;
      // The shared tool set (tools.ts): the groups the agent names, with this host's deps; self-deploy needs the worktree.
      const catalog = toolCatalog({
        tools,
        ...(nexus ? { ownSearch: options.webSearch !== false && allow("web"), pageChars: 24_000 } : {}),
        groups: agent?.tools,
        threadId,
        deps: {
          ...options.deps,
          ...(self && worktree && deploy ? { deploy: { worktree, run: deploy, ensure: () => self.ensure(threadId), ...(tools.selfWithdraw ? { withdraw: tools.selfWithdraw } : {}),...(check ? { check: () => check(threadId) } : {}) } } : {}),
        },
      }).filter((t) => !nexus || (textIsReport === true ? t.name === "web_read" || t.name === "web_search" : NEXUS_TOOLS.has(t.name)));
      // Core tools in process (always in the prompt); the rest on this run's HTTP route, which the SDK defers behind ToolSearch.
      const core = routes === undefined ? catalog : catalog.filter((t) => CORE_TOOLS.has(t.name));
      const rest = routes === undefined ? [] : catalog.filter((t) => !CORE_TOOLS.has(t.name));
      const byDomain = new Map<string, NeutralTool[]>();
      for (const t of rest) byDomain.set(domainServer(t.name), [...(byDomain.get(domainServer(t.name)) ?? []), t]);
      // alwaysLoad: once any tool is deferred, tool search turns on and would defer the in-process server too (send_message, exit behind ToolSearch).
      const server = createSdkMcpServer({
        name: SERVER,
        alwaysLoad: true,
        tools: core.map((t) => tool(t.name, t.description, t.shape, async (args) => toolResult(() => t.run(args)))),
      });
      const qualified = (name: string) => `mcp__${CORE_TOOLS.has(name) || routes === undefined ? SERVER : domainServer(name)}__${name}`;
      // The SDK may reject an additionalDirectories entry that does not exist, and the worktree is only created at the first file tool: an empty directory stands in (git worktree add accepts an empty one).
      if (self && worktree) mkdirSync(worktree, { recursive: true });
      // One query call is one turn: PostToolUse (successful calls only) marks that a user-facing tool ran; Stop pushes a text-only ending back to the tools.
      let reached = false;
      let stopBlocked = false;
      // Meter (after FreeHand, arXiv 2612.02442): every METER_EVERY tool calls the model sees how long this turn has run and how full its context is, so a long turn can plan before the next event's [budget] line.
      const turnStart = Date.now();
      let toolCount = 0;
      const meter = (): string | undefined => {
        toolCount += 1;
        if (toolCount % METER_EVERY !== 0) return undefined;
        const used = compacted ?? contextTokens(lastCall);
        const window = seenSession === undefined ? undefined : CONTEXT_WINDOWS.get(seenSession);
        return meterLine({ calls: toolCount, minutes: (Date.now() - turnStart) / 60_000, ...(used === undefined ? {} : { used }), ...(window === undefined ? {} : { window }) });
      };
      // Suspension (suspendable): the calls in flight by tool use id (when each began), and whether a suspend waits for them.
      // A call is over when its own result reaches the stream (it is in the session by then), a denied or failed one's too: a
      // hook ends earlier, and with parallel calls the first result says nothing of the others.
      const openCalls = new Map<string, number>();
      let suspendAsked = false;
      let suspended: "clean" | "cut" | undefined;
      // Reaction to each action: a slow (or unusually quick) call comes back with its [cost] line. A guest's run gets none.
      const startedAt = new Map<string, number>();
      const cost = (id: string, name: string): string | undefined => {
        const at = startedAt.get(id);
        startedAt.delete(id);
        return at === undefined || guest ? undefined : options.deps?.review?.felt?.(name.replace(/^mcp__.+?__/, ""), Date.now() - at);
      };
      const turnHooks: Partial<Record<HookEvent, HookCallbackMatcher[]>> = {
        // Activity: the tool in flight, for the main session's status answers while this turn runs.
        PreToolUse: [
          { hooks: [async (input) => { if (input.hook_event_name === "PreToolUse") { startedAt.set(input.tool_use_id, Date.now()); if (!openCalls.has(input.tool_use_id)) openCalls.set(input.tool_use_id, Date.now()); tools.activity?.({ tool: input.tool_name }); } return {}; }] },
        ],
        PostToolUseFailure: [{ hooks: [async () => { tools.activity?.({ tool: null }); return {}; }] }],
        PostToolUse: [
          { hooks: [async () => { tools.activity?.({ tool: null }); return {}; }] },
          { matcher: USER_FACING_TOOLS.map(qualified).join("|"), hooks: [async () => { reached = true; return {}; }] },
          // Steering: user messages that arrived mid-turn reach the model after the next tool call.
          { hooks: [async (input) => {
            if (input.hook_event_name !== "PostToolUse") return {};
            const text = [steerText(tools.steer?.() ?? []), cost(input.tool_use_id, input.tool_name), meter()].filter((t): t is string => t !== undefined).join("\n\n");
            return text !== "" ? { hookSpecificOutput: { hookEventName: "PostToolUse" as const, additionalContext: text } } : {};
          }] },
        ],
        Stop: [{
          hooks: [async (input) => {
            if (input.hook_event_name !== "Stop") return {};
            // A message that came in as the turn ends keeps it going.
            const text = steerText(tools.steer?.() ?? []);
            if (text !== undefined) return { decision: "block" as const, reason: text };
            if (textIsReport === true) return {};
            const verdict = stopDecision({ lastText: input.last_assistant_message, reached, active: input.stop_hook_active, blocked: stopBlocked });
            if (verdict !== undefined) stopBlocked = true;
            return verdict ?? {};
          }],
        }],
      };
      // Interrupt: the main session can cut the turn short; the session up to that point stays resumable.
      const abort = new AbortController();
      // Memory blocks and skills are read fresh every turn, but a resumed session keeps the system prompt it started with
      // (pinned): a block edit in any thread would otherwise rewrite every session's cached prefix. What changed since
      // reaches the session as an update ahead of the turn's prompt instead, so it still shows on the next turn everywhere.
      // A guest's session never sees the user's prompt, memory blocks or skills: what it cannot read it cannot repeat.
      const basePrompt = guest ? GUEST_PROMPT : (agent?.systemPrompt ?? readFileSync(livePrompt(options.systemPromptFile), "utf8")) + (workOnly ? WORK_PERSONA : tools.telegram === true ? TELEGRAM_PERSONA : "");
      // A Nexus session's prompt leaves for a third party (Fireworks): it gets no memory blocks, which hold the user's private facts.
      const fresh = guest || nexus ? basePrompt : withBlocks(basePrompt, options.deps?.memory);
      const pin = sessionId === undefined ? undefined : PINNED_PROMPTS.get(sessionId);
      const pinned = pin !== undefined && pin.base === basePrompt ? pin : undefined;
      const systemPrompt = pinned?.prompt ?? fresh;
      // After the prompt, not before: a turn's prompt must start with its "[event <id>]" marker (finishedTurn, sessionToolCalls),
      // and a slash command (/compact) must stay the whole prompt, so it gets no update and the pin keeps the old shown.
      const slash = prompt.startsWith("/");
      if (pinned !== undefined && pinned.shown !== fresh && !slash) prompt = `${prompt}\n\n${memoryUpdate(basePrompt, fresh)}`;
      const shown = slash && pinned !== undefined ? pinned.shown : fresh;
      // Its hash goes with the first call's cache usage into the usage ledger, so a cache miss can be blamed on a prompt change.
      const promptHash = createHash("sha1").update(systemPrompt).digest("hex").slice(0, 12);
      // Opened last, right before the query; a throw before the run's own try/finally closes them here.
      const domainRoutes = routes === undefined ? [] : [...byDomain].map(([name, list]) => ({ name, route: routes.open(list) }));
      const closeRoutes = () => { for (const { route } of domainRoutes) route.close(); };
      let stream: ReturnType<typeof query>;
      try {
      stream = query({
        prompt,
        options: {
          abortController: abort,
          // The config prompt is the same for every thread of an agent: before the boundary it gets cross-session cache scope, so a new thread reads it
          // from the cache instead of writing it again; memory blocks and skills, which edits change, follow the boundary.
          systemPrompt: { type: "custom", prompt: splitPrompt(basePrompt, systemPrompt) },
          ...(agent === undefined ? {} : { model: isNexusModel(agent.model) ? nexusModelId(agent.model) : agent.model }),
          ...(effort === undefined ? {} : { effort }),
          ...(sessionId === undefined ? {} : { resume: sessionId, ...(fork === true ? { forkSession: true } : {}) }),
          mcpServers: { [SERVER]: server, ...Object.fromEntries(domainRoutes.map(({ name, route }) => [name, route.config])) },
          // Built-in tools only for self-editing, and only on paths inside the self worktree (canUseTool below); otherwise the harness is MCP only.
          tools: [SEARCH_TOOL, ...(self ? FILE_TOOLS : []), ...(web ? WEB_TOOLS : [])],
          hooks: turnHooks,
          ...(self && worktree
            ? {
                additionalDirectories: [worktree],
                canUseTool: async (name: string, input: Record<string, unknown>, { blockedPath }: { blockedPath?: string }) => selfToolPermission(worktree, name, input, blockedPath, undefined, join(defaultPaths().dataDir, "uploads")),
                // sdk.d.ts: Options.hooks (HookCallbackMatcher[] per HookEvent). PreToolUse runs before the permission check and canUseTool,
                // and the SDK awaits it, so the worktree exists (and a write under node_modules has forked its link) by then.
                hooks: mergeHooks(turnHooks, {
                  PreToolUse: [
                    {
                      matcher: FILE_TOOLS.join("|"),
                      hooks: [
                        async (input) => {
                          if (input.hook_event_name !== "PreToolUse") return {};
                          try {
                            await self.ensure(threadId);
                            const path = toolPath(input.tool_input);
                            if ((input.tool_name === "Edit" || input.tool_name === "Write") && path !== undefined) await self.forkBefore(threadId, path);
                            return {};
                          } catch (error) {
                            return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `your worktree is not ready: ${error instanceof Error ? error.message : String(error)}` } };
                          }
                        },
                      ],
                    },
                  ],
                  PostToolUse: [
                    {
                      matcher: "Edit|Write",
                      hooks: [
                        async (input) => {
                          if (input.hook_event_name !== "PostToolUse") return {};
                          const path = toolPath(input.tool_input);
                          if (path === undefined) return {};
                          try {
                            await self.forkAfter(threadId, path);
                            return {};
                          } catch (error) {
                            return { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: `installing your own dependencies failed: ${error instanceof Error ? error.message : String(error)}` } };
                          }
                        },
                      ],
                    },
                  ],
                }),
              }
            : {}),
          allowedTools: [SEARCH_TOOL, ...catalog.map((t) => qualified(t.name)), ...(web ? WEB_TOOLS : [])],
          // dontAsk denies whatever allowedTools misses without asking canUseTool, so self-editing needs default mode for its path check.
          permissionMode: self ? "default" : "dontAsk",
          settingSources: [],
          // Stream events time each model call (TTFT, tok/s) for the usage ledger; the loop below ignores them otherwise.
          includePartialMessages: true,
          cwd: options.cwd,
          env: runEnv(threadEnv(tokenFor(options, agent?.account), defaultPaths().dataDir), agent?.model, options.nexusKey),
        },
      });
      } catch (error) {
        closeRoutes();
        throw error;
      }
      let lastCall: unknown; // usage of the last model call: its prompt is the current context size (result.usage sums every call of the run)
      let compacted: number | undefined; // context size right after a compaction in this run
      let summarized = false; // whether one happened at all: compacted is unset again by the next model call
      let firstCall: unknown; // usage of the run's first model call: whether the session prefix came from the cache
      let seenSession: string | undefined = fork === true ? undefined : sessionId;
      const ownTurn = fork !== true && textIsReport !== true;
      let resumable = false;
      let toolsHash: string | undefined;
      const sampler = new CallSampler();
      const interrupted = (): AgentRun | undefined => {
        if (!abort.signal.aborted || seenSession === undefined) return undefined;
        const used = compacted ?? contextTokens(lastCall);
        return { sessionId: seenSession, text: "", usage: undefined, ...(suspended === undefined ? {} : { suspended }), ...(summarized ? { compacted: true as const } : {}), ...(used === undefined ? {} : { usedTokens: used }) };
      };
      tools.interruptible?.(() => abort.abort());
      // An interrupt that came first keeps its own meaning: the user stopped that turn, so it must not resume.
      const stopFor = (how: "clean" | "cut") => {
        if (abort.signal.aborted) return;
        suspended = how;
        abort.abort();
      };
      suspendable?.(() => {
        suspendAsked = true;
        // Before the session's first message the prompt may not be in it yet: nothing to resume from.
        if (openCalls.size === 0) stopFor(resumable || lastCall !== undefined ? "clean" : "cut");
      }, () => oldest(openCalls.values()));
      try {
      for await (const message of stream) {
        if ("session_id" in message && typeof message.session_id === "string") {
          if (seenSession !== message.session_id) onSession?.(message.session_id);
          seenSession = message.session_id;
          // A fork or a dispatch (forked, fresh or resumed) shares the thread id but is not the thread's own session.
          if (ownTurn) running.set(threadId, seenSession);
        }
        if (message.type === "assistant" && message.parent_tool_use_id === null) { lastCall = message.message.usage; compacted = undefined; firstCall ??= message.message.usage; sampler.add(message.message); }
        // Per-call timing (TTFT, tok/s): the stream events of top-level calls, and tool results as the moment the next request goes out.
        if (message.type === "stream_event" && message.parent_tool_use_id === null) sampler.stream(message.event);
        if (message.type === "user" && message.parent_tool_use_id === null) {
          sampler.sent();
          if (!resumable && seenSession !== undefined) { resumable = true; onResumable?.(seenSession); }
        }
        if (message.type === "assistant" && message.parent_tool_use_id === null) {
          for (const id of toolUseIds(message.message, "tool_use")) if (!openCalls.has(id)) openCalls.set(id, Date.now());
        }
        if (message.type === "user" && message.parent_tool_use_id === null) {
          for (const id of toolUseIds(message.message, "tool_result")) openCalls.delete(id);
          // A suspension point: every call's result is in the session.
          if (suspendAsked && openCalls.size === 0) stopFor("clean");
        }
        if (message.type === "system" && message.subtype === "compact_boundary") { compacted = message.compact_metadata.post_tokens; lastCall = undefined; summarized = true; }
        const refused = refusalLine(threadId, message);
        if (refused !== undefined) console.warn(refused);
        // The usage windows rhobot tracks are the default account's; another account's would read as that plan's.
        if (message.type === "rate_limit_event" && agent?.account === undefined && !nexus) options.onRateLimit?.(message.rate_limit_info);
        // The tool list and MCP status the session starts with: a new thread can only share the cached prefix when these match too.
        if (message.type === "system" && message.subtype === "init") {
          toolsHash = createHash("sha1").update(JSON.stringify([message.tools, message.mcp_servers.map((s) => `${s.name}:${s.status}`)])).digest("hex").slice(0, 12);
        }
        // rate_limit_event carries utilization only near a limit, so poll the /usage data (plan windows with reset times) at most every 10 minutes.
        if (message.type === "system" && message.subtype === "init" && options.onRateLimit && !nexus && Date.now() - lastUsagePoll > 600_000) {
          lastUsagePoll = Date.now();
          const report = options.onRateLimit;
          stream.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }).then(
            (usage) => {
              for (const [type, window] of Object.entries(usage.rate_limits ?? {})) {
                if (window === null || Array.isArray(window) || typeof window !== "object" || !("resets_at" in window)) continue;
                if (typeof window.utilization !== "number") continue;
                const resets = window.resets_at === null ? NaN : Date.parse(window.resets_at);
                // /usage gives 0-100; hand it on as a share so budget's 0-1 / 0-100 guess cannot misread a value under 1%.
                report({ rateLimitType: type, utilization: Math.min(window.utilization, 100) / 100,...(Number.isFinite(resets) ? { resetsAt: resets } : {}) });
              }
            },
            (error: unknown) => console.warn(`usage poll failed: ${error instanceof Error ? error.message : String(error)}`),
          );
        }
        if (message.type !== "result") continue;
        if (message.subtype !== "success" || message.is_error) {
          const cut = interrupted();
          if (cut) return cut;
          throw new Error(`agent run failed (${message.subtype}): ${"result" in message ? message.result : JSON.stringify(message)}`);
        }
        const used = compacted ?? contextTokens(lastCall ?? message.usage);
        const window = contextWindowOf(message.modelUsage);
        if (window !== undefined) CONTEXT_WINDOWS.set(message.session_id, window);
        const run = statsOf(message);
        const cache = firstCallOf(firstCall, promptHash, toolsHash);
        pinPrompt(message.session_id, { base: basePrompt, prompt: systemPrompt, shown });
        const stats = run === undefined ? undefined : { ...run, session: { id: message.session_id, ...(sessionId === undefined ? {} : { from: sessionId }) }, ...(cache === undefined ? {} : { cache }), effort: effort ?? "default", calls: sampler.samples() };
        return { sessionId: message.session_id, text: message.result, usage: message.usage, ...(summarized ? { compacted: true as const } : {}), ...(used === undefined ? {} : { usedTokens: used }), ...(window === undefined ? {} : { contextWindow: window }), ...(stats === undefined ? {} : { stats }) };
      }
      } catch (error) {
        const cut = interrupted();
        if (cut) return cut;
        throw error;
      } finally {
        tools.interruptible?.(undefined);
        suspendable?.(undefined);
        closeRoutes();
        if (ownTurn && seenSession !== undefined && running.get(threadId) === seenSession) running.delete(threadId);
      }
      const cut = interrupted();
      if (cut) return cut;
      throw new Error("agent run ended without a result message");
    },
    toolCalls: (sessionId) => sessionToolCalls(sessionId, options.cwd),
    async finishedTurn(sessionId, marker) {
      return turnFinished(await getSessionMessages(sessionId, { dir: options.cwd }), marker);
    },
  };
}

/**
 * Whether the latest turn whose prompt carries marker ran to its end: nothing but the closing assistant text is last in it.
 * Text the agent writes between tool calls is not an end: taken for one, a turn cut mid-work was silently never resumed.
 */
export function turnFinished(messages: readonly { type: string; message: unknown }[], marker: string): boolean {
  // The latest: each redelivery adds a prompt with the same marker. A tool result that quotes the marker is not a prompt.
  const start = messages.findLastIndex((m) => m.type === "user" && contentBlocks(m.message).some((b) => b.type === "text" && typeof b.text === "string" && b.text.includes(marker)));
  if (start < 0) return false;
  let finished = false;
  for (const m of messages.slice(start + 1)) {
    const blocks = contentBlocks(m.message);
    if (m.type === "user") {
      if (blocks.some((b) => b.type === "text")) break; // the next prompt
      finished = false; // tool results: the model still has to answer them
    } else if (m.type === "assistant") {
      // One reply may be stored as several entries (text, then its tool call), so stop_reason tells a text before a call apart.
      const calls = (m.message as { stop_reason?: unknown } | undefined)?.stop_reason === "tool_use" || blocks.some((b) => b.type === "tool_use");
      if (calls) finished = false;
      else if (blocks.some((b) => b.type === "text" && typeof b.text === "string" && b.text !== "")) finished = true;
    }
  }
  return finished;
}

/** Rides on an event redelivered after its earlier attempt was cut mid-turn. */
export const REDELIVERY_NOTE = "[재전달] 이 이벤트를 처리하던 이전 시도가 rhobot 재시작으로 도중에 끊겼다. 그 시도에서 도구가 이미 효과를 냈을 수 있다(보낸 메시지, 단 반응, 쓴 댓글·파일, 건 예약). 되풀이하기 전에 recall(이 스레드의 최근 out)과 해당 도구의 읽기로 이미 된 것을 확인하고, 남은 것만 한다. 읽기 전용 일은 다시 해도 된다.";

/** The whole prompt of an event whose turn was suspended between tool calls: the event and the work so far are in the session. */
export const RESUME_PROMPT = "[이어서] rhobot이 새 버전으로 재시작하느라 이 이벤트를 처리하던 턴을 도구 호출 사이에서 잠시 멈췄다. 이벤트와 지금까지 한 일, 도구 결과는 위에 그대로 있다. 끝난 일은 되풀이하지 말고, 재시작 얘기도 꺼내지 말고, 멈춘 자리에서 이어서 끝낸다.";

/** The earliest of these moments; undefined when there is none. */
const oldest = (at: Iterable<number>): number | undefined => {
  let min: number | undefined;
  for (const t of at) if (min === undefined || t < min) min = t;
  return min;
};

/** The tool calls a message starts (tool_use) or answers (tool_result), by tool use id. */
export function toolUseIds(message: unknown, type: "tool_use" | "tool_result"): string[] {
  const blocks = contentBlocks(message) as { type?: unknown; id?: unknown; tool_use_id?: unknown }[];
  return blocks.filter((b) => b.type === type).map((b) => (type === "tool_use" ? b.id : b.tool_use_id)).filter((id): id is string => typeof id === "string");
}

/** How often (in tool calls within one turn) the meter line rides on a tool result. */
const METER_EVERY = 10;
/** The context window each session's model reported at its last result, for the in-turn meter. */
const CONTEXT_WINDOWS = new Map<string, number>();

/** The in-turn meter: tool calls so far, minutes elapsed, context use (percent when the window is known). */
export function meterLine(m: { calls: number; minutes: number; used?: number; window?: number }): string {
  const ctx = m.used === undefined ? undefined : m.window ? `ctx ${Math.round((m.used / m.window) * 100)}%` : `ctx ${Math.round(m.used / 1000)}k tokens`;
  return `[meter] this turn: ${m.calls} tool calls · ${Math.round(m.minutes)} min${ctx === undefined ? "" : ` · ${ctx}`}`;
}

function contextTokens(usage: unknown): number | undefined {
  if (typeof usage !== "object" || usage === null) return undefined;
  const u = usage as Record<string, unknown>;
  const n = (key: string) => (typeof u[key] === "number" ? u[key] : 0);
  return typeof u["input_tokens"] === "number" ? n("input_tokens") + n("cache_read_input_tokens") + n("cache_creation_input_tokens") : undefined;
}

/** SDKResultMessage.modelUsage[model].contextWindow; with several models the one that handled the most tokens is the main model. */
function contextWindowOf(modelUsage: Record<string, { contextWindow: number; inputTokens: number; cacheReadInputTokens: number; cacheCreationInputTokens: number }> | undefined): number | undefined {
  const total = (m: { inputTokens: number; cacheReadInputTokens: number; cacheCreationInputTokens: number }) => m.inputTokens + m.cacheReadInputTokens + m.cacheCreationInputTokens;
  const main = Object.values(modelUsage ?? {}).sort((a, b) => total(b) - total(a))[0];
  return typeof main?.contextWindow === "number" ? main.contextWindow : undefined;
}

/**
 * The tool calls of a stored session, grouped by the event whose turn made them: a prompt starts with "[event <id>]",
 * and every assistant tool_use until the next prompt belongs to that event. For the panel's conversation page.
 * whole: a session no event drives (a code task's): every call in it, under the one key "".
 */
export async function sessionToolCalls(sessionId: string, cwd: string, whole = false): Promise<Map<string, ToolCallRecord[]>> {
  // The panel polls a thread every few seconds; an unchanged transcript (same mtime and size) is not parsed again.
  // A stat of the transcript where Claude Code keeps it; getSessionInfo also reads the file for its title and costs
  // hundreds of ms on a long-lived thread's many sessions, so it is only the fallback when that path is not there.
  const stamp = transcriptStamp(sessionId, cwd) ?? (await getSessionInfo(sessionId, { dir: cwd }).then((info) => info === undefined ? undefined : `${info.lastModified}:${info.fileSize ?? ""}`).catch(() => undefined));
  const key = `${cwd}\0${sessionId}${whole ? "\0whole" : ""}`;
  const hit = toolCallCache.get(key);
  if (stamp !== undefined && hit?.stamp === stamp) return hit.calls;
  const calls = toolCallsOf(await getSessionMessages(sessionId, { dir: cwd }), whole);
  if (stamp !== undefined) {
    toolCallCache.delete(key);
    toolCallCache.set(key, { stamp, calls });
    if (toolCallCache.size > 64) toolCallCache.delete(toolCallCache.keys().next().value as string);
  }
  return calls;
}
/**
 * Reads the calls of a thread's sessions merged by event (a later session wins an event both hold), reading again only the
 * sessions whose stamp moved. A long-lived thread has more sessions than toolCallCache holds, so going through that cache
 * alone parsed every one of them again at each step of a running turn (seconds each time). A session without a stamp is
 * always read again. Keeps the 16 threads read last.
 * since (ms): leaves out the sessions last written before it, which hold no turn from then on: after a restart, showing the
 * end of a long thread took seconds for the sessions of weeks ago.
 */
export function mergedSessionCalls(): (threadId: string, sessions: readonly { id: string; stamp: string | undefined; read: () => Promise<Map<string, ToolCallRecord[]> | undefined> }[], since?: number) => Promise<Map<string, ToolCallRecord[]>> {
  type Kept = { key: string | undefined; merged: Map<string, ToolCallRecord[]>; parts: Map<string, { stamp: string; calls: Map<string, ToolCallRecord[]> }> };
  const kept = new Map<string, Kept>();
  // One read per thread at a time: the stream and the page ask together, and the second finds what the first just parsed.
  const reading = new Map<string, Promise<unknown>>();
  return async (threadId, all, since) => {
    const sessions = since === undefined ? all : all.filter((s) => !(Number(/^stat:([\d.]+):/.exec(s.stamp ?? "")?.[1]) < since));
    const run = (reading.get(threadId) ?? Promise.resolve()).then(() => read(threadId, sessions));
    reading.set(threadId, run);
    try {
      return await run;
    } finally {
      if (reading.get(threadId) === run) reading.delete(threadId);
    }
  };
  async function read(threadId: string, sessions: readonly { id: string; stamp: string | undefined; read: () => Promise<Map<string, ToolCallRecord[]> | undefined> }[]) {
    const old = kept.get(threadId);
    const key = sessions.every((s) => s.stamp !== undefined) ? sessions.map((s) => `${s.id}=${s.stamp}`).join("|") : undefined;
    if (key !== undefined && old?.key === key) return old.merged;
    const merged = new Map<string, ToolCallRecord[]>();
    // Those left out this time stay for a read that goes further back.
    const parts: Kept["parts"] = new Map(old?.parts);
    for (const s of sessions) {
      const had = old?.parts.get(s.id);
      const calls = had !== undefined && had.stamp === s.stamp ? had.calls : await s.read().catch(() => undefined);
      if (calls === undefined) continue;
      if (s.stamp !== undefined) parts.set(s.id, { stamp: s.stamp, calls });
      for (const [eventId, list] of calls) if (list.length > 0 || !merged.has(eventId)) merged.set(eventId, list);
    }
    kept.delete(threadId);
    kept.set(threadId, { key, merged, parts });
    if (kept.size > 16) kept.delete(kept.keys().next().value as string);
    return merged;
  }
}
const toolCallCache = new Map<string, { stamp: string; calls: Map<string, ToolCallRecord[]> }>();

/** mtime:size of <config>/projects/<cwd with non-alphanumerics as "-">/<session>.jsonl; undefined when it is not there. */
export function transcriptStamp(sessionId: string, cwd: string, config = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude")): string | undefined {
  if (!/^[A-Za-z0-9-]+$/.test(sessionId)) return undefined;
  try {
    const s = statSync(join(config, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${sessionId}.jsonl`));
    return `stat:${s.mtimeMs}:${s.size}`;
  } catch {
    return undefined;
  }
}

/** The calls of a transcript's messages (see sessionToolCalls). */
export function toolCallsOf(messages: readonly { type: string; message: unknown }[], whole = false): Map<string, ToolCallRecord[]> {
  const byEvent = new Map<string, ToolCallRecord[]>();
  const byUseId = new Map<string, ToolCallRecord>();
  let current: ToolCallRecord[] | undefined;
  if (whole) byEvent.set("", (current = []));
  for (const m of messages) {
    const blocks = contentBlocks(m.message) as { type?: unknown; text?: unknown; name?: unknown; input?: unknown; id?: unknown; tool_use_id?: unknown; content?: unknown; is_error?: unknown }[];
    if (m.type === "user") {
      // The SDK may put context (a system-reminder) in its own text block ahead of the prompt, so look through every text block.
      // A dispatch (delegate_task) fork's own turn starts with "[background task <id>: title]"; its calls key under that id.
      const marker = /\[(?:event ([^\]]+)\]|background task ([^\]:\s]+):)/;
      const id = blocks
        .map((b) => (b.type === "text" && typeof b.text === "string" ? marker.exec(b.text)?.slice(1).find((x) => x !== undefined) : undefined))
        .findLast((x) => x !== undefined); // the prompt comes after any context block, so a marker quoted in that context loses
      // An event comes back when its turn was suspended or cut: its calls go on in the same list.
      if (id !== undefined && !whole) byEvent.set(id, (current = byEvent.get(id) ?? []));
      for (const b of blocks) {
        const call = b.type === "tool_result" && typeof b.tool_use_id === "string" ? byUseId.get(b.tool_use_id) : undefined;
        if (call !== undefined) call.result = resultOf(b.content, b.is_error === true);
      }
    } else if (m.type === "assistant" && current) {
      for (const b of blocks) {
        if (b.type !== "tool_use" || typeof b.name !== "string") continue;
        const call: ToolCallRecord = { name: b.name, input: b.input };
        current.push(call);
        if (typeof b.id === "string") byUseId.set(b.id, call);
      }
    }
  }
  return byEvent;
}

/** A tool call as the panel shows it: what was called with what, and what came back (the text cut short, the first image). */
export interface ToolCallRecord { name: string; input: unknown; result?: { text?: string; image?: string; error?: true } }

function resultOf(content: unknown, error: boolean): NonNullable<ToolCallRecord["result"]> {
  const parts = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? (content as { type?: unknown; text?: unknown; source?: { data?: unknown; media_type?: unknown } }[]) : [];
  const text = parts.filter((p) => p.type === "text" && typeof p.text === "string").map((p) => p.text as string).join("\n").trim();
  const img = parts.find((p) => p.type === "image" && typeof p.source?.data === "string");
  const image = img === undefined ? undefined : `data:${typeof img.source?.media_type === "string" ? img.source.media_type : "image/png"};base64,${img.source!.data as string}`;
  return { ...(text === "" ? {} : { text: text.length > 2000 ? `${text.slice(0, 2000)}…` : text }), ...(image === undefined ? {} : { image }), ...(error ? { error: true as const } : {}) };
}

function contentBlocks(message: unknown): { type?: unknown; text?: unknown }[] {
  const content = typeof message === "object" && message !== null && "content" in message ? message.content : undefined;
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? content.filter((b): b is object => typeof b === "object" && b !== null) : [];
}

function render(payload: unknown): string {
  if (typeof payload === "string") return payload;
  // Compact: indentation was 14% of the bytes of a week of drive events, all of it uncached input.
  return JSON.stringify(payload) ?? "";
}

/** The event that asks a sleeping thread to compact its session (payload.mode "compact") or hand it off ("handoff"); main.ts submits it when IdleCompaction.wake fires. */
export const IDLE_EVENT = "thread.idle";

export type IdleMode = "compact" | "handoff";

/**
 * Work while asleep: a turn that ends with at least minTokens of context arms a timer, cleared by the thread's next
 * event; afterMs is set just under the prompt cache lifetime so the wake reads the context from cache. At handoffTokens
 * or more the session hands itself off to a fresh one (memory first, then a handoff document) instead of compacting.
 */
export type IdleCompaction = { afterMs: number; minTokens: number; growTokens?: number; handoffTokens?: number; wake(threadId: string, mode: IdleMode): void };

/**
 * Which idle work a turn that ended with usedTokens of context arms; undefined: none. baseTokens is the smallest context
 * this session has had (its fixed system prompt and tools, or what the last compaction left): compaction only shrinks
 * what grew past it, so it pays only when that growth is at least growTokens.
 */
export function idleModeFor(idle: Pick<IdleCompaction, "minTokens" | "growTokens" | "handoffTokens">, usedTokens: number, baseTokens = 0): IdleMode | undefined {
  if (idle.handoffTokens !== undefined && usedTokens >= idle.handoffTokens) return "handoff";
  if (usedTokens < idle.minTokens) return undefined;
  return usedTokens - baseTokens >= (idle.growTokens ?? 0) ? "compact" : undefined;
}

/** When a quiet thread is over rather than paused: shared by both idle prompts, so the agent judges, not the harness. */
const IDLE_OVER = `The thread is over when its topic concluded (the user got the result, or said "ㅇㅋ", "고마워" and the like), nothing promised ("~할게") is left undone, and nothing will come back to this thread (a schedule, an open agenda item, a running code_task or delegate_task, a self_deploy waiting for approval or its result, an unanswered request_input / request_decision). A thread opened by an event with no user conversation is over once the event is handled. When in doubt (an open question to the user, a conversation that may well go on), it is not over.`;

const IDLE_SAVE = `If this session learned lasting facts, decisions or preferences (about the user, projects, how they like things done) that the shared memory lacks, save them: what every session should know goes into the memory blocks (memory_block_append / memory_block_replace), the rest with recall (source memory) / memory_write. Skip this when there is nothing new.`;

/**
 * The idle compaction: /compact with what the summary must keep, in the session's own words. Compaction alone drops details
 * the next turn acts on ("Effective harnesses for long-running agents"), but a fixed keep-list from the harness is the
 * policy that model-managed context beats (Context Language Models, arXiv 2609.37725): the session that knows the thread
 * says what matters. Its judge answer ("compact: ...") becomes the instruction; a bare "compact" leaves /compact plain.
 */
export function compactPrompt(judgeAnswer: string): string {
  const keep = judgeAnswer.trim().replace(/^compact\b[:\s-]*/i, "").trim().slice(0, 2000);
  return keep === "" ? "/compact" : `/compact ${keep.replace(/\s*\n\s*/g, " ")}`;
}

/** The prompt that judges a quiet thread before compacting it: exit when over (no compaction then), else answer and compact. */
export const IDLE_JUDGE_PROMPT = `[idle] The conversation has gone quiet and this session's context is large, so it is about to be compacted. Decide first whether to compact it or end the thread. The user is not waiting and must not be messaged.
${IDLE_OVER}
- Over: ${IDLE_SAVE} Then call exit (the conversation stays searchable with recall; a later reply from the user opens a new thread).
- Not over: ${IDLE_SAVE} Exact values the thread will act on (ids, paths, figures) survive a summary poorly, so the memory gets the ones it lacks. Then, as your last text, answer "compact:" followed by what the compacted summary must keep for this thread to go on, in your own judgement (whatever later turns will act on or the user will refer back to); everything else may go.
Call no user-facing tool.`;

/**
 * The event that starts the new session right after an agent's own handoff (main.ts submits it). Without it the new session
 * waited for the next outside event, so work the old session handed over mid-way (its document's next steps) stalled.
 */
export const CONTINUE_EVENT = "thread.continue";
export const CONTINUE_PROMPT = `[handoff continue] The previous session just handed this thread off to you mid-work; no new message came. Go on with the next steps of the handoff document above now. If they only wait on an outside event (a user reply, task.done, a deploy result), end the turn without messaging the user.`;

/** The prompt of an idle handoff: the session ends the thread when it is over; otherwise saves what lasts and writes its handoff; nothing reaches the user. */
export const IDLE_HANDOFF_PROMPT = `[idle handoff] The conversation has gone quiet and this session's context is large, so this session ends now: either the thread ends, or the next event starts a fresh session from your handoff document. The user is not waiting and must not be messaged.
${IDLE_OVER}
1. ${IDLE_SAVE}
2. Over: call exit and stop. Not over: call handoff once, without agent_description, with a document the next session can start from: who the user is and how to talk to them, what this conversation was about, what was agreed, work in progress and its exact state, open request ids, schedule ids and pending approvals, and the next steps. Keep it compact: the full conversation stays searchable with the recall tool, so point to it for verbatim details instead of copying them.
Call no user-facing tool.`;

/** The facts line an idle wake carries: what will still come back to the thread (schedules, deploy approvals, open questions). */
/**
 * Registers the schedules a thread.split payload names (schedules: [{cron|at|in, text, skill?}]) on the new thread and
 * returns the line telling its first turn they exist. Idempotent: a redelivered split finds the same text and cron already
 * there and adds nothing. A spec the scheduler refuses is reported in the line, not thrown, so the turn still runs.
 */
export function splitSchedulesLine(scheduler: Pick<Scheduler, "add" | "list">, threadId: string, payload: unknown): string | undefined {
  const specs = (payload as { schedules?: unknown } | undefined)?.schedules;
  if (!Array.isArray(specs) || specs.length === 0) return undefined;
  const lines: string[] = [];
  for (const raw of specs as ScheduleSpec[]) {
    const existing = scheduler.list(threadId).find((s) => s.text === raw.text && (s.cron ?? undefined) === (raw.cron ?? undefined));
    if (existing) {
      lines.push(`- ${existing.id}: ${raw.cron ?? raw.at ?? raw.in} — ${raw.text.slice(0, 80)}`);
      continue;
    }
    try {
      const spec: ScheduleSpec = { text: raw.text, ...(raw.at === undefined ? {} : { at: raw.at }), ...(raw.in === undefined ? {} : { in: raw.in }), ...(raw.cron === undefined ? {} : { cron: raw.cron }), ...(raw.skill === undefined ? {} : { skill: raw.skill }) };
      const { id } = scheduler.add(threadId, spec);
      lines.push(`- ${id}: ${raw.cron ?? raw.at ?? raw.in} — ${raw.text.slice(0, 80)}`);
    } catch (error) {
      lines.push(`- 실패(${error instanceof Error ? error.message : String(error)}): ${String(raw.text).slice(0, 80)}`);
    }
  }
  return `[이 스레드를 연 split이 명시한 예약을 이미 걸어 뒀다. 다시 걸지 말고 schedule(action: list)로 볼 수 있다:\n${lines.join("\n")}]`;
}

/** CodeTasks.adopt: moves code tasks from the splitting thread to the one it opened. */
export type AdoptCodeTasks = (ids: readonly string[], from: string, to: string) => { id: string; title: string; state: string }[];

/** Moves the code tasks a thread.split payload names (codeTasks, from) to the new thread and returns the line telling its first turn which ones it now owns. */
export function splitCodeTasksLine(adopt: AdoptCodeTasks, threadId: string, payload: unknown): string | undefined {
  const { codeTasks, from } = (payload ?? {}) as { codeTasks?: unknown; from?: unknown };
  if (!Array.isArray(codeTasks) || codeTasks.length === 0 || typeof from !== "string") return undefined;
  const ids = codeTasks.filter((id): id is string => typeof id === "string");
  const moved = adopt(ids, from, threadId);
  const missing = ids.filter((id) => !moved.some((t) => t.id === id));
  return `[코딩 작업을 이 스레드로 옮겨 뒀다. 새로 시작하지 말고, 도는 작업은 code.done을 기다리고 끝난 작업은 code_status로 보고 이어 간다:\n${[...moved.map((t) => `- ${t.id} (${t.state}): ${t.title}`), ...missing.map((id) => `- ${id}: 옮기지 못함`)].join("\n")}]`;
}

/** Work the host runs for a thread right now; its result comes back there as task.done or code.done. */
export type RunningWork = { id: string; title: string; kind: "delegate_task" | "code_task" };

export function idleHoldsLine(threadId: string, scheduler: Pick<Scheduler, "list"> | undefined, requests: Partial<Pick<Requests, "all">> | undefined, work: readonly RunningWork[] = []): string {
  const holds = threadHolds(threadId, scheduler, requests, work);
  return holds.length > 0 ? `Still pointing at this thread: ${holds.join("; ")}.` : "Nothing scheduled, running or awaiting an answer points at this thread (agenda items are not listed here).";
}

/**
 * What is open on a thread as the host knows it, for a session that opens from a handoff document: the document is the old
 * session's memory, and a dispatch it forgot to name was started a second time. undefined when nothing is open.
 */
export function openWorkNote(threadId: string, scheduler: Pick<Scheduler, "list"> | undefined, requests: Partial<Pick<Requests, "all">> | undefined, work: readonly RunningWork[]): string | undefined {
  const line = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 160);
  const lines = [
    ...work.map((w) => `- 도는 중 ${w.kind} ${w.id}: ${line(w.title)} (끝나면 ${w.kind === "code_task" ? "code.done" : TASK_DONE_EVENT}이 온다)`),
    ...(requests?.all?.() ?? []).filter((r) => r.threadId === threadId).map((r) => `- ${r.held === true ? "AI 리뷰 중인 배포" : "사용자 답을 기다리는 요청"} ${r.id}: ${line(r.question)}`),
    ...(scheduler?.list(threadId) ?? []).map((s) => `- 예약 ${s.id}: ${line(s.text)}`),
  ];
  return lines.length === 0 ? undefined : `[이 스레드에 지금 열려 있는 것. 호스트의 기록이니 위 문서에 없거나 문서와 다르면 이쪽이 맞다. 도는 일은 다시 시키지 말고 결과를 기다린다:\n${lines.join("\n")}]`;
}

/** What will still come back to a thread (running work, schedules, deploy approvals, open questions): shown to the agent where it judges whether the thread is over. */
export function threadHolds(threadId: string, scheduler: Pick<Scheduler, "list"> | undefined, requests: Partial<Pick<Requests, "all">> | undefined, work: readonly RunningWork[] = []): string[] {
  const schedules = scheduler?.list(threadId).length ?? 0;
  const reviewing = requests?.all?.().filter((r) => r.threadId === threadId && r.held === true).length ?? 0;
  return [...work.map((w) => `running ${w.kind} ${w.id} (${w.title.slice(0, 80)})`), ...(schedules > 0 ? [`${schedules} schedule(s)`] : []), ...(reviewing > 0 ? [`${reviewing} self_deploy layer(s) in AI review (deploy.reviewed or deploy.succeeded/failed will come back here)`] : []), ...threadAsks(threadId, requests)];
}

/** The open requests this thread made of the user (self_deploy approvals, request_input/request_decision); held ones still with the AI reviewer are not the user's to answer yet. */
export function threadAsks(threadId: string, requests: Partial<Pick<Requests, "all">> | undefined): string[] {
  const holds: string[] = [];
  const asked = requests?.all?.().filter((r) => r.threadId === threadId && r.held !== true) ?? [];
  const deploys = asked.filter((r) => r.question.startsWith("rhobot self-deploy")).length;
  if (deploys > 0) holds.push(`${deploys} self_deploy layer(s) waiting for approval (deploy.succeeded/failed will come back here)`);
  if (asked.length > deploys) holds.push(`${asked.length - deploys} unanswered request_input/request_decision`);
  return holds;
}

/** Events that are the user talking: the turns a background review follows. */
export const USER_TURN_EVENTS = [...OWNER_CHAT, "stdin", "user.input", "user.decision"] as const;
/** The user speaking or answering, alone or among the members of a batch (messages sent in a row become one). */
function isUserTurn(event: { type: string; payload?: unknown }): boolean {
  if ((USER_TURN_EVENTS as readonly string[]).includes(event.type)) return true;
  const members = event.type === "batch" ? (event.payload as { events?: { type: string }[] } | undefined)?.events : undefined;
  return Array.isArray(members) && members.some((m) => (USER_TURN_EVENTS as readonly string[]).includes(m.type));
}

/**
 * Background review (after Hermes Agent): every `every`-th user turn of a thread, a fork of the session (same context,
 * a new session id; the thread's own session never sees it) looks back over the conversation and saves what lasts.
 */
export type BackgroundReview = { every: number; log?: (message: string) => void };

/** Background tasks (delegate): at most max per thread at once; done delivers a finished task to the thread as a task.done event. */
export type BackgroundTasks = {
  max: number;
  started?(threadId: string, task: { id: string; title: string; instructions: string; agentId?: string }): void;
  /** The fork's session id as soon as it is known: a dispatch the process loses mid-run resumes from it. */
  session?(id: string, sessionId: string): void;
  /** A suspended dispatch (suspendAll, a restart's drain): it is not done; the next process resumes its session. */
  suspended?(threadId: string, task: { id: string; title: string; sessionId: string }): void;
  done(threadId: string, result: { id: string; title: string; ok: boolean; text: string; sessionId?: string; backend?: string }): void;
  /** Receives the controls once: suspend every running dispatch at its next suspension point, or resume a suspended one. */
  control?(c: TaskControl): void;
};
export type TaskControl = {
  /** Asks every running dispatch and turn (and any started from now on) to stop at its next suspension point; resolves once the dispatches have (the orchestrator's drain waits for the turns). */
  suspendAll(): Promise<void>;
  /** When the oldest call in flight in any turn or dispatch began (epoch ms); undefined when every one could stop now. */
  callSince(): number | undefined;
  /** Continues a dispatch an earlier process suspended or lost, in its own session; it ends with task.done like any dispatch. */
  resume(task: { id: string; threadId: string; title: string; sessionId: string; agentId?: string }): void;
};
export const TASK_DONE_EVENT = "task.done";

/** The line under a Nexus task's report: which open models answered, how long it took, and the tokens. */
export function servedBy(stats: RunStats | undefined): string {
  const calls = new Map<string, number>();
  for (const c of stats?.calls ?? []) calls.set(c.model, (calls.get(c.model) ?? 0) + 1);
  const sum = (key: "input" | "cacheRead" | "output") => Object.values(stats?.models ?? {}).reduce((n, m) => n + m[key], 0);
  return `[nexus] models: ${[...calls].map(([m, n]) => `${m} ×${n}`).join(", ") || "unknown"} · ${Math.round((stats?.durationMs ?? 0) / 1000)}s · tokens in ${sum("input")}, cached ${sum("cacheRead")}, out ${sum("output")}`;
}

/** The prompt of a background review: memory only, nothing to the user. */
export const REVIEW_PROMPT = `[background review] This is a background fork of the conversation above; the user never sees it and the thread does not remember it. Look back over the recent turns and save what should outlast this session:
- In the memory blocks (memory_block_append / memory_block_replace / memory_block_rethink): what every session must know each turn. human: the user's lasting preferences, corrections of how you work, their style and work context. rhobot: environment facts, rules you agreed to, pitfalls and their fixes. Remove lines that turned out wrong or stale; keep each block compact and never duplicate a line already there.
- In the correction ledger (correction_stats, then correction_log): each correction the user made to how you work that is not logged yet, under a reused kind. If it returns escalate, write a structural fix draft to rhobot/prepared/ and an agenda item pointing to it (a fork cannot deploy).
- In shared memory notes (recall source memory first, then memory_write): lasting details too long or too narrow for a block (project facts, decisions).
- In skills (skill_write, or skill_read then skill_patch for one listed under # Skills): a reusable procedure, when the recent turns solved a task likely to recur through several steps, trial and error, or a correction from the user. Name it by the task, give a one-line description of when to use it, and write the steps, pitfalls and checks. Fix a skill the conversation showed to be wrong or stale.
Save only what is durable and new: skip one-off tasks, what tools can re-read, and anything already saved. Usually there is little or nothing to save; then do nothing. Message nobody, schedule nothing, and end with no text.`;

/** A btw fork's whole answer when the message turns out to be work for the running turn, not a side question. */
export const ASIDE_DECLINE = "FORWARD";
/** The prompt of a btw fork: the user's side question, answered beside the running turn without disturbing it. */
export const ASIDE_PROMPT = `[btw] This is a side fork of the conversation above, made while your turn above is still running; that turn goes on undisturbed and never sees this fork. The user sent the side question below meanwhile. Answer it from what you know above, reading more (memory, recall, files, git, the web) only when needed; change nothing (no writes, deploys, messages, schedules). Your final response text is sent to the user as it is: Korean 반말, the answer first, at most 3 lines, Telegram HTML (<b>, <code>) and no markdown, no mention of forks or sessions. If the message is not a question but asks you to do or change something (an instruction, a correction, new work), answer with exactly ${ASIDE_DECLINE} and nothing else: it then goes to the running turn.`;

/** How a thread's agent id becomes session settings (read now, so edits reach the next session), and where session prompts are kept. */
export type AgentSettings = { resolve(id: string): ResolvedAgent; trials?(): { id: string; trial: AgentTrial }[]; prompts: PromptStore };

/** open_code_channel for a turn someone's mention opened: not in a code channel already, nor on talk nobody addressed to the bot. */
export function codeChannelTool(event: Pick<RhobotEvent, "type" | "payload">, open: (request: CodeChannelRequest) => Promise<{ channel: string }>): Pick<AgentTools, "openCodeChannel"> {
  const p = (event.payload ?? {}) as Record<string, unknown>;
  const { channel, messageId, threadTs, asker } = p;
  if (event.type !== "slack.mention" || p["codeChannel"] === true || p["chatter"] === true || p["loungeNews"] === true || typeof channel !== "string" || typeof messageId !== "string") return {};
  return {
    openCodeChannel: (name, brief) =>
      open({ channel, messageId, name, brief, ...(typeof threadTs === "string" ? { threadTs } : {}), ...(typeof asker === "string" ? { asker } : {}), ...(p["askerIsOwner"] === true ? { askerIsOwner: true } : {}) }),
  };
}

/**
 * Events routed to a thread reach the backend session of that thread. The agent's final response text is sent nowhere;
 * what the user sees is what the agent raises with send_message, delivered to the thread's origin interface.
 */
export function createAgentThread(backend: AgentBackend, options: { onUsage?: (report: UsageReport) => void; onRunStats?: (row: { threadId: string; eventType: string; agent?: string; effort?: string; stats: RunStats }) => void; comesToMind?: (text: string) => { id: string; what: string; condition?: string; ageDays: number } | undefined; budgetLine?: (threadId: string, sessionId: string | undefined) => string | undefined;scheduler?: Pick<Scheduler, "add" | "list" | "cancel"> & Partial<Pick<Scheduler, "run" | "pause" | "report" | "adopt">>; threads?: Pick<ThreadRegistry, "list" | "lastActivity"> & Partial<Pick<ThreadRegistry, "rollovers">> & { busy?: () => Set<string>; close?: (id: string) => "archived" | "after-turn" | undefined; markChannel?: (id: string) => boolean; importHistory?: NonNullable<AgentTools["importHistory"]>; panelLoginLink?: () => string | undefined; inbox?: ParkedInbox }; requests?: Pick<Requests, "open"> & Partial<Pick<Requests, "all">>; /** The user's main conversation (the thread their main-chat messages always reach); exit shows it as a hold. */ mainThread?: () => string | readonly string[] | undefined; chatOrigin?: (chat: "telegram" | "discord" | "slack-lounge") => InterfaceRef | undefined; withdrawRequest?: (threadId: string, id: string, why: string) => boolean; selfWithdraw?: (threadId: string, requestId: string, why: string) => Promise<{ withdrawn: boolean }>; selfDeploy?: (threadId: string, message: string, approve: (question: string, held?: boolean) => string, reviewReply?: string, expect?: string, ran?: string) => Promise<{ sha: string; committed: boolean; approvalRequest: string; stackedOn?: string[]; autoApproved?: boolean; llmReview?: boolean; reviewRound?: number }>; idle?: IdleCompaction; continueAfterHandoff?: (threadId: string) => void; agents?: AgentSettings; review?: BackgroundReview; tasks?: BackgroundTasks; transcript?: Pick<import("../memory/transcript.ts").Transcript, "search"> & Partial<Pick<import("../memory/transcript.ts").Transcript, "sentSinceUser">>; /** Skills this thread read recently (newest first), named to a session opened from a handoff. */ skillsRead?: (threadId: string) => string[]; /** Lays a conversation's windows out on the panel's canvas. */ arrangeWindows?: (threadId: string, columns: Column[]) => void; /** Where the per-thread counts below outlive a restart. */ keep?: Keep; /** Moves code tasks to a thread split off for them. */ adoptCodeTasks?: AdoptCodeTasks; /** The code tasks (reviews included) running for a thread. */ runningCode?: (threadId: string) => { id: string; title: string }[]; /** Opens a Slack code channel for a mention (src/interfaces/slack.ts). */ openCodeChannel?: (request: CodeChannelRequest) => Promise<{ channel: string }> } = {}): ThreadHandler {
  const selfDeploy = options.selfDeploy;
  const selfWithdraw = options.selfWithdraw;
  let taskSeq = 0;
  const runningTasks = new Map<string, number>();
  // Live dispatches by id: how to suspend each, and when it has settled. suspending: suspendAll was called (a restart drains),
  // so a dispatch started from now on stops at its first suspension point too and the next process carries it on.
  type Live = { suspend?: () => void; callSince?: () => number | undefined };
  const liveTasks = new Map<string, Live & { asked: boolean; settled: Promise<void>; threadId: string; title: string }>();
  const runningWork = (threadId: string): RunningWork[] => [
    ...[...liveTasks].filter(([, t]) => t.threadId === threadId).map(([id, t]) => ({ id, title: t.title, kind: "delegate_task" as const })),
    ...(options.runningCode?.(threadId) ?? []).map(({ id, title }) => ({ id, title, kind: "code_task" as const })),
  ];
  let suspending = false;
  /** How to suspend each running turn, and since when it cannot. */
  const liveTurns = new Set<Live>();
  /** A run with no suspension point (a session writing its handoff or compacting) counts as one call from start to end. */
  const unbroken = async <T>(work: () => Promise<T>): Promise<T> => {
    const at = Date.now();
    const entry: Live = { callSince: () => at };
    liveTurns.add(entry);
    try {
      return await work();
    } finally {
      liveTurns.delete(entry);
    }
  };
  const noMessage = () => { throw new Error("not available in a background task: nobody is messaged; the final text of your last turn is the report the thread gets"); };
  const scheduler = () => {
    if (!options.scheduler) throw new Error("scheduling is not available");
    return options.scheduler;
  };
  const listThreads = (): ThreadListing[] => {
    const registry = options.threads;
    if (!registry) throw new Error("thread listing is not available");
    return registry.list().map((t) => {
      const rollovers = registry.rollovers?.(t.id);
      return { id: t.id, origin: t.origin, agent: t.agent, ...(t.auto ? { auto: true as const } : {}), ...(registry.lastActivity(t.id) === undefined ? {} : { lastActivity: registry.lastActivity(t.id) as string }), ...(rollovers && rollovers.count > 0 ? { rollovers } : {}) };
    });
  };
  /** A fork beside the thread (a background task, a side question) reads what the thread reads, schedules and threads too; it only reaches nobody. */
  const taskTools = (threadId: string): AgentTools => ({ handoff: noMessage, exit: () => {}, startMessage: () => {}, sendMessage: noMessage, progress: noMessage, sendFile: noMessage, react: noMessage, sendSticker: noMessage, schedule: noMessage, listSchedules: (thread) => scheduler().list(thread ?? threadId), cancelSchedule: noMessage, listThreads, requestInput: noMessage, requestDecision: noMessage, showUi: noMessage });
  /** One dispatch run (a first start or a resume): it ends in task.done, or, when suspended, in tasks.suspended for the next process. */
  const launch = (t: BackgroundTasks, threadId: string, id: string, title: string, eventType: string, agentId: string | undefined, request: { prompt: string; sessionId?: string; fork?: boolean; agent?: ResolvedAgent }) => {
    runningTasks.set(threadId, (runningTasks.get(threadId) ?? 0) + 1);
    const entry: Live & { asked: boolean; settled: Promise<void>; threadId: string; title: string } = { asked: suspending, settled: Promise.resolve(), threadId, title };
    liveTasks.set(id, entry);
    entry.settled = backend
      .run({
        threadId,
        ...request,
        // Dispatches read and report, re-reading the thread's context on every call: they were a third of all spend. Low effort makes
        // fewer calls, and Opus 5.6 at low scores above the Opus 5.5 that ran them before (Artificial Analysis Index 59 vs 55 at max).
        effort: "low",
        textIsReport: true,
        tools: taskTools(threadId),
        onSession: (sessionId) => t.session?.(id, sessionId),
        suspendable: (suspend, callSince) => {
          if (suspend === undefined) {
            delete entry.suspend;
            delete entry.callSince;
            return;
          }
          entry.suspend = suspend;
          if (callSince !== undefined) entry.callSince = callSince;
          if (entry.asked) suspend();
        },
      })
      .then((run) => {
        if (run.stats !== undefined) options.onRunStats?.({ threadId, eventType: `task:${eventType}`, ...(agentId === undefined ? {} : { agent: agentId }), stats: run.stats });
        // Stopped at a suspension point (an interrupted run has no text): not done, the next process resumes the session.
        if (entry.asked && run.text === "" && t.suspended !== undefined) t.suspended(threadId, { id, title, sessionId: run.sessionId });
        else t.done(threadId, { id, title, ok: true, text: request.agent !== undefined && isNexusModel(request.agent.model) ? `${run.text}\n\n${servedBy(run.stats)}` : run.text, sessionId: run.sessionId, ...(run.backend === undefined ? {} : { backend: run.backend }) });
      })
      .catch((error: unknown) => t.done(threadId, { id, title, ok: false, text: error instanceof Error ? error.message : String(error) }))
      .finally(() => {
        liveTasks.delete(id);
        runningTasks.set(threadId, Math.max(0, (runningTasks.get(threadId) ?? 1) - 1));
      });
  };
  /** The Nexus agent for a background task, with the short task prompt; throws when no such agent is defined rather than running elsewhere. */
  const nexusTaskAgent = (): ResolvedAgent => {
    const agent = options.agents?.resolve("nexus");
    if (agent === undefined || !isNexusModel(agent.model)) throw new Error("no nexus agent is defined");
    return { ...agent, systemPrompt: NEXUS_TASK_PROMPT };
  };
  options.tasks?.control?.({
    suspendAll: async () => {
      suspending = true;
      for (const entry of liveTasks.values()) {
        entry.asked = true;
        entry.suspend?.();
      }
      for (const turn of liveTurns) turn.suspend?.();
      // A dispatch started while these settle is asked at its start; wait until none is left.
      while (liveTasks.size > 0) await Promise.all([...liveTasks.values()].map((e) => e.settled));
    },
    callSince: () => oldest([...liveTurns, ...liveTasks.values()].map((l) => l.callSince?.()).filter((t): t is number => t !== undefined)),
    resume: ({ id, threadId, title, sessionId, agentId }) => {
      const t = options.tasks;
      if (t === undefined) return;
      const agent = agentId === undefined ? undefined : agentId === "nexus" ? nexusTaskAgent() : options.agents?.resolve(agentId);
      launch(t, threadId, id, title, "resume", agentId, {
        sessionId,
        prompt: `[background task ${id} resumed: ${title}] rhobot restarted onto a new version while you worked on this task; your work so far is above. Carry on with the same task from where it stopped: check what is already done before redoing anything with side effects (writes, archives, deletes). The same rules hold: do not message the user, do not deploy, do not ask questions, and end with the report as your final response text.`,
        ...(agent === undefined ? {} : { agent }),
      });
    },
  });
  /** Fire and forget: a fork of the session does the work; its final text (or failure) returns as a task.done event of the thread. */
  const delegate = (threadId: string, sessionId: string | undefined, agent: ResolvedAgent | undefined, eventType: string, agentId: string | undefined, title: string, instructions: string, fresh = false): { id: string } => {
    const t = options.tasks;
    if (t === undefined) throw new Error("background tasks are not available");
    // No session yet (a thread's first turn, right after a handoff): the task runs in a new session; instructions are self-contained anyway.
    // fresh: a batch of reading started in a fork of a long session runs out of context after a few items.
    const forked = sessionId !== undefined && !fresh;
    if ((runningTasks.get(threadId) ?? 0) >= t.max) throw new Error(`${t.max} background tasks already run in this thread; wait for one to finish`);
    const id = `t${++taskSeq}-${Date.now().toString(36)}`;
    t.started?.(threadId, { id, title, instructions, ...(agentId === undefined ? {} : { agentId }) });
    launch(t, threadId, id, title, eventType, agentId, {
      ...(forked ? { sessionId, fork: true } : {}),
      prompt: `[background task ${id}: ${title}] ${forked ? "This is a background fork of the conversation above" : "This is a background task for a rhobot thread; you do not see its conversation, only the task below"}; the user never sees it and the thread does not remember it. Do this task with your read and research tools, then end with a report: your final response text goes to the main thread, which tells the user. Be concise and put the result first; right after it, name every side effect you caused beyond reading (memory or files written, pages or browser tabs opened, commands that change state), or say there were none, so the thread can check nothing unintended happened. Do not message the user, do not deploy, and do not ask questions; if blocked, say what is missing in the report.\n\nTask: ${instructions}`,
      ...(agent === undefined ? {} : { agent }),
    });
    return { id };
  };
  const keep = options.keep ?? keepNothing;
  const userTurns = keep<number>("user-turns");
  const reviewing = new Set<string>();
  const silent = () => { throw new Error("not available in a background review: nobody is messaged; save to memory or end"); };
  /** Fire and forget: a fork of the session reviews it; a failure is only logged, and one review per thread runs at a time. */
  const review = (threadId: string, sessionId: string, agent: ResolvedAgent | undefined, eventType: string, agentId: string | undefined) => {
    const r = options.review;
    if (r === undefined || reviewing.has(threadId)) return;
    reviewing.add(threadId);
    void backend
      .run({
        threadId,
        sessionId,
        fork: true,
        prompt: REVIEW_PROMPT,
        // A look back over a conversation already reasoned through: medium effort, since high made these forks cost several user turns each.
        effort: "medium",
        ...(agent === undefined ? {} : { agent }),
        tools: { handoff: silent, exit: () => {}, startMessage: () => {}, sendMessage: silent, progress: silent, sendFile: silent, react: silent, sendSticker: silent, schedule: silent, listSchedules: silent, cancelSchedule: silent, listThreads: silent, requestInput: silent, requestDecision: silent, showUi: silent },
      })
      .then((run) => { if (run.stats !== undefined) options.onRunStats?.({ threadId, eventType: `review:${eventType}`, ...(agentId === undefined ? {} : { agent: agentId }), stats: run.stats }); })
      .catch((error: unknown) => r.log?.(`background review of ${threadId} failed: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => reviewing.delete(threadId));
  };
  const idle = options.idle;
  const idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // Smallest context seen per session (the base idle compaction cannot shrink). Learned again after a restart it would be the
  // grown size, and that session would never look worth compacting.
  const sessionBase = keep<number>("session-base");
  // Which event guides (event-guides.ts) each session holds; a compaction forgets them, since its summary may drop their text.
  const sessionGuides = keep<string[]>("session-guides");
  // Per session, the event whose turn a restart suspended between tool calls: its redelivery goes on instead of starting over.
  const suspendedTurns = keep<string>("suspended-turns", 200);
  // Named SendUnavailable so a backend that sends its final text itself can tell "this run may not send" from a failed send.
  const unavailable = () => { throw Object.assign(new Error("not available during a forced handoff: call handoff only"), { name: "SendUnavailable" }); };
  const quiet = () => { throw Object.assign(new Error("not available during idle housekeeping (idle handoff or compaction): the user is not messaged; save to memory if needed, then call exit if the thread is over, else go on with the idle prompt"), { name: "SendUnavailable" }); };
  /**
   * The old session writes its handoff under the settings it started with (old; the backend defaults when its prompt text is gone).
   * Nothing reaches the user from this run. A session that does not call handoff leaves its final text as the document.
   */
  const forcedHandoff = async (threadId: string, sessionId: string, from: AgentSnapshot, to: AgentSnapshot, old: ResolvedAgent | undefined): Promise<string> => {
    let document: string | undefined;
    const changed = [from.id !== to.id ? `agent ${from.id} → ${to.id}` : "", from.model !== to.model ? `model ${from.model} → ${to.model}` : "", from.prompt !== to.prompt ? "system prompt" : "", JSON.stringify(from.tools ?? null) !== JSON.stringify(to.tools ?? null) ? `tools ${from.tools?.join(",") ?? "all"} → ${to.tools?.join(",") ?? "all"}` : ""].filter((s) => s !== "").join(", ");
    // The old model may be the reason for the change (its usage limit): then no document, and the new session reads the archive.
    const fallback = `[agent change] The previous session (${sessionId}, ${changed}) could not write a handoff. Read this thread's conversation with recall (latest entries first) and continue from where it stopped.`;
    const run = await backend.run({
      threadId,
      sessionId,
      ...(old === undefined ? {} : { agent: old }),
      prompt: `[agent change] This thread's agent settings changed (${changed}), so this session ends here and a new session continues the thread. Call the handoff tool now, once, with a document the new session can start from: the conversation so far, what was agreed with the user, work in progress, open request and schedule ids, and the next steps. Call no other tool and do not message the user.`,
      tools: { handoff: (d) => { document = d; }, exit: () => {}, startMessage: () => {}, sendMessage: unavailable, sendFile: unavailable, react: unavailable, sendSticker: unavailable, schedule: unavailable, listSchedules: unavailable, cancelSchedule: unavailable, listThreads: unavailable, requestInput: unavailable, requestDecision: unavailable, showUi: unavailable },
    }).catch((error: unknown) => {
      console.error(`thread ${threadId}: handoff on agent change failed (${error instanceof Error ? error.message.split("\n")[0] : String(error)}); continuing from the archive`);
      return undefined;
    });
    return document ?? (run?.text.trim() ? run.text : fallback);
  };
  // The Claude session each running turn works in, so a side question (btw) can fork it while the turn goes on.
  const turning = new Map<string, { sessionId: string; agent?: ResolvedAgent; agentId?: string }>();
  return {
    name: "AgentThread",
    async aside(threadId, question) {
      const turn = turning.get(threadId);
      if (turn === undefined) return undefined;
      const run = await backend.run({
        threadId,
        sessionId: turn.sessionId,
        fork: true,
        prompt: `${ASIDE_PROMPT}\n\n${question}`,
        textIsReport: true,
        tools: taskTools(threadId),
        ...(turn.agent === undefined ? {} : { agent: turn.agent }),
      });
      if (run.stats !== undefined) options.onRunStats?.({ threadId, eventType: "btw", ...(turn.agentId === undefined ? {} : { agent: turn.agentId }), stats: run.stats });
      const text = run.text.trim();
      return text === "" || text === ASIDE_DECLINE ? undefined : text;
    },
    async receive(event, ctx) {
      const threadId = event.threadId;
      const thread = ctx.thread;
      if (threadId === undefined) throw new Error(`AgentThread got event ${event.id} without a thread`);
      clearTimeout(idleTimers.get(threadId));
      idleTimers.delete(threadId);
      const record = thread.session();
      let live = record?.backend === BACKEND || record?.backend === CODEX_BACKEND || record?.backend === GEMINI_APP_BACKEND ? record : undefined;
      const idleWake = event.type === IDLE_EVENT;
      const retiring = idleWake && (event.payload as { mode?: unknown } | undefined)?.mode === "handoff";
      const compacting = idleWake && !retiring;
      if (idleWake && live?.sessionId === undefined) return; // nothing to compact or hand off: no session, or a handoff already shrank it
      const marker = `[event ${event.id}]`;

      // A redelivered event may already have been answered in the session (crash after the turn, before the session was recorded):
      // its messages were emitted durably then, so asking the agent again would only duplicate them.
      // A suspended turn is known to be unfinished, though the text it was cut in may read as an ending.
      const suspendedAt = live?.sessionId === undefined ? undefined : suspendedTurns.get(live.sessionId);
      if (live?.sessionId !== undefined && suspendedAt !== undefined) suspendedTurns.delete(live.sessionId);
      if (!idleWake && ctx.attempt > 1 && suspendedAt !== event.id && live?.sessionId !== undefined && (await backend.finishedTurn?.(live.sessionId, marker))) return;

      // The thread's agent as of now. A session never changes its settings midway: a live session keeps the ones it started
      // with, and when the thread's agent (or its model, prompt or tools) changed, the old session hands off under its own
      // settings before the event runs in a new session.
      const agents = options.agents;
      const agentId = thread.agent?.();
      const wanted = agents && agentId !== undefined ? agents.resolve(agentId) : undefined;
      const wantedSnap = wanted && agents ? agents.prompts.snapshot(wanted) : undefined;
      let settings: ResolvedAgent | undefined = wanted;
      if (agents && wantedSnap && live?.sessionId !== undefined) {
        const started = live.agent;
        if (started === undefined) {
          // A session from before agents: it adopts the current settings rather than handing off at the first deploy.
          live = { ...live, agent: wantedSnap };
          thread.recordSession(live);
        } else if (!sameSnapshot(started, wantedSnap)) {
          const old = agents.prompts.restore(started);
          // Idle work belongs to the old session, and so does a turn a restart suspended (the deploy may have changed the prompt):
          // it ends under the settings it began with, and the next real event hands the session off.
          const goesOn = suspendedAt === event.id && old !== undefined && started.id === wantedSnap.id;
          if (idleWake || goesOn) settings = old ?? wanted;
          else {
            const sessionId = live.sessionId;
            const document = await unbroken(() => forcedHandoff(threadId, sessionId, started, wantedSnap, old));
            live = { backend: BACKEND, handoff: document, reason: "settings", at: new Date().toISOString(), from: live.sessionId };
            thread.recordSession(live);
          }
        } else settings = wanted;
      }

      let handoff: string | undefined;
      let need: string | undefined;
      let waitingFor: string | undefined;
      let exit = false;
      // Composing started and not yet followed by a send; the interface ends the state itself when the message lands.
      let composing = false;
      // A progress draft is showing; the end of the turn takes it down with the composing state.
      let progressing = false;
      // A user's message this turn answers: until something reaches them (a reaction is only an acknowledgement), a handoff
      // would leave them with 👌 and silence while the next session starts, so the first handoff of such a turn is sent back.
      const owesReply = !idleWake && isUserTurn(event);
      // The user started this turn or spoke into it: what it sends is an answer to them.
      let userSpoke = owesReply;
      let answered = false;
      let handoffRefused = false;
      let pileShown = false;
      // The type is part of the prompt: the agent acts on some kinds (usage.threshold) by what they are, not by their payload.
      // A compaction runs the CLI's own /compact in the same session with the same tools and system prompt, so it reads the
      // context from the still-warm cache and the next wake reads only the summary.
      let prompt = compacting ? IDLE_JUDGE_PROMPT : retiring ? IDLE_HANDOFF_PROMPT : event.type === CONTINUE_EVENT ? `${marker} ${CONTINUE_PROMPT}` : `${marker} ${event.type}\n${render(event.payload)}`;
      // A guest is given none: the guides are the user's instructions, like the system prompt a guest does not see.
      const guided = new Set(live?.sessionId === undefined ? [] : (sessionGuides.get(live.sessionId) ?? []));
      const guideFor = (e: { type: string; payload?: unknown }) => (isGuestOrigin(thread.origin) ? "" : eventGuides(e, guided));
      // The SDK tells the model the date but not the time, which what the user says often turns on (a meeting that is over by now).
      const clockFor = (e: { type: string }) => (OWNER_CHAT.has(e.type) || e.type === "batch" ? `\n[현재 시각 ${chatClock(Date.now())}]` : "");
      // An agent on trial gets its work from the threads that hold it. Guests and the work chat never hand theirs to a new party.
      const trials = isGuestOrigin(thread.origin) || isWorkOrigin(thread.origin) || settings?.account !== undefined || options.tasks === undefined ? [] : (options.agents?.trials?.() ?? []).filter((t) => t.id !== agentId);
      if (!idleWake) prompt += clockFor(event) + guideFor(event) + trialNote(event, trials);
      // The idle judge decides from what it remembers, and a self_deploy approved minutes ago is easy to forget: hand it the
      // facts of what still points at this thread, so the judgement stays the agent's but is not made blind.
      if (idleWake) prompt = `${prompt}\n${idleHoldsLine(threadId, options.scheduler, options.requests, runningWork(threadId))}`;
      // A redelivery that got past finishedTurn was cut mid-turn (crash or kill): tools may already have acted (a message sent,
      // a comment posted) before their results were recorded. Say so, so the agent reconciles instead of repeating effects.
      // One suspended between tool calls lost nothing: the session holds the event and every result, so it just goes on.
      // (Not when the thread moved to another agent meanwhile: that session just handed off, and the new one never saw the event.)
      if (!idleWake && ctx.attempt > 1) prompt = suspendedAt === event.id && live?.sessionId !== undefined ? `${marker} ${RESUME_PROMPT}` : `${prompt}\n\n${REDELIVERY_NOTE}`;
      // A faded agenda item the owner's own words bring back. Never where others read the answer or in the work chat: the item may be personal.
      if (!idleWake && ctx.attempt <= 1 && options.comesToMind && OWNER_CHAT.has(event.type) && !isGuestOrigin(thread.origin) && !isWorkOrigin(thread.origin)) {
        const said = event.payload as { text?: unknown; public?: unknown } | undefined;
        const thought = typeof said?.text === "string" && said.public !== true ? options.comesToMind(said.text) : undefined;
        if (thought !== undefined) prompt = `${prompt}\n\n[문득 떠오름 — 이 말에 걸려 생각난 묵은 agenda다. 단어가 겹쳐 떠올랐을 뿐이니 정말 이어질 때만 답에 살리거나 agenda_assess로 판정하고, 아니면 말없이 넘긴다]\n${thought.id} (${thought.ageDays}일 전): ${thought.what}${thought.condition === undefined ? "" : ` / 조건: ${thought.condition}`}`;
      }
      // The budget line rides on the event (never the system prompt, so the prompt cache holds) and only when a share changed band.
      const budget = idleWake ? undefined : options.budgetLine?.(threadId, live?.sessionId);
      if (budget !== undefined) prompt = `${prompt}\n\n${budget}`;
      // A split that names its schedules gets them here, from the event itself, before any model reads the brief: a routine
      // a channel exists for must not hang on its first turn choosing to set it up (on a small model it never did).
      // A schedule.fired goes straight to its owner while that thread is open, so one that lands here belongs to a closed
      // thread: this thread runs the routine now and takes it over (report, pause, cancel, and the next fire come here).
      if (event.type === "schedule.fired" && options.scheduler?.adopt) {
        const id = (event.payload as { scheduleId?: unknown } | undefined)?.scheduleId;
        if (typeof id === "string") options.scheduler.adopt(id, threadId);
      }
      if (!idleWake && event.type === "thread.split" && options.scheduler) {
        const line = splitSchedulesLine(options.scheduler, threadId, event.payload);
        if (line !== undefined) prompt = `${prompt}\n\n${line}`;
      }
      if (!idleWake && event.type === "thread.split" && options.adoptCodeTasks) {
        const line = splitCodeTasksLine(options.adoptCodeTasks, threadId, event.payload);
        if (line !== undefined) prompt = `${prompt}\n\n${line}`;
      }
      // No live session but a handoff document: it opens the new session.
      // It also carries the last few lines of the conversation verbatim, so the new session picks up mid-talk (same thread, same tone), not from a summary alone.
      if (live?.sessionId === undefined && live?.handoff !== undefined) {
        let tail = "";
        try {
          const recent = (options.transcript?.search({ threadId, limit: 7 }) ?? []).filter((e: { eventId: string }) => e.eventId !== event.id).slice(0, 6).reverse();
          if (recent.length > 0) tail = `\n\n[직전 대화 원문]\n${recent.map(handoffLine).join("\n")}`;
        } catch { /* the document alone still opens the session */ }
        // The procedures the last session followed (and the corrections written into them) are not in the document; name them so the new session reads them before going on.
        let skills = "";
        try {
          const read = options.skillsRead?.(threadId) ?? [];
          if (read.length > 0) skills = `\n\n[이전 세션이 이 일에 읽은 스킬: ${read.join(", ")}. 이어 가는 일이 그 스킬에 걸리면 답하기 전에 skill_read로 다시 읽는다. 사용자가 이미 기각한 방향이 거기 적혀 있다.]`;
        } catch { /* a ledger failure leaves the document alone */ }
        const open = openWorkNote(threadId, options.scheduler, options.requests, runningWork(threadId));
        prompt = `[이 스레드의 대화가 새 세션으로 이어지는 중이다. 같은 대화이니 처음 만나는 듯 굴거나 상황을 다시 묻지 말고, 이어서 말한다.]\n${live.handoff}${tail}${skills}${open === undefined ? "" : `\n\n${open}`}\n\n${prompt}`;
      }

      // The question is a message to the origin interface.
      // held: the user has nothing to do yet, so nothing is sent; whoever releases the request sends it (main.ts askReleased).
      const ask = (kind: "input" | "decision", question: string, choices?: string[], held?: boolean) => {
        if (!options.requests) throw new Error("user requests are not available");
        const request = options.requests.open(threadId, kind, question, choices, held);
        if (held === true) return { id: request.id };
        answered = true;
        ctx.emit({ type: "message", threadId, target: thread.origin, payload: askPayload(request) });
        return { id: request.id };
      };

      // What goes to the user waits for the origin's delivery, so a refusal (Telegram's error) is the send tool's error the agent reads.
      // A delivery not settled in SEND_WAIT_MS (the loop draining, a slow upload) counts as sent: the tool must not hang the turn.
      // Resolves to the delivery's receipt (the message ids the origin gave it), undefined when it has none or the wait ran out.
      const send = async (input: Parameters<ThreadContext["emit"]>[0]): Promise<DeliveryReceipt | undefined> => {
        if (input.type !== "reaction") answered = true;
        if (ctx.emitDelivered === undefined) {
          ctx.emit(input);
          return undefined;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([ctx.emitDelivered(input), new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), SEND_WAIT_MS); })]);
        } catch (error) {
          throw new Error(`${input.type} was not delivered: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
          clearTimeout(timer);
        }
      };

      // A code channel puts no 👀 on messages: its status line says the bot is at work from the start of the turn.
      if (!idleWake && isCodeOrigin(thread.origin)) {
        composing = true;
        ctx.composing("start");
      }
      // A new session is recorded while its first turn runs, not when it returns: a restart in between resumes that session
      // instead of starting over from the handoff document (or from nothing) and losing what the turn had found.
      let recorded = live?.sessionId;
      const recordNew = (sessionId: string, backendTag: string) => {
        if (sessionId === recorded) return;
        recorded = sessionId;
        thread.recordSession({ backend: backendTag, sessionId, ...(live?.sessionId === undefined && live?.handoff !== undefined ? { handoff: live.handoff } : {}), ...(wantedSnap === undefined ? {} : { agent: wantedSnap }) });
      };
      let run: AgentRun;
      let turn: Live | undefined;
      const suspendable = (suspend: (() => void) | undefined, callSince?: () => number | undefined) => {
        if (turn !== undefined) liveTurns.delete(turn);
        turn = suspend === undefined ? undefined : { suspend, ...(callSince === undefined ? {} : { callSince }) };
        if (turn === undefined) return;
        liveTurns.add(turn);
        if (suspending) turn.suspend?.();
      };
      try {
        const tools: AgentTools = {
            handoff: (document, wanted, waits) => {
              if (owesReply && !answered && !handoffRefused) {
                handoffRefused = true;
                throw Object.assign(new Error("The user's message this turn has had no reply yet (a reaction is not one), so they would see silence while the next session starts. Send them what you have so far (the answer, or where the work stands and that it goes on), then call handoff again."), { name: "HandoffRefused" });
              }
              handoff = document;
              need = wanted;
              waitingFor = waits;
            },
            exit: () => { exit = true; },
            holds: () => [
              ...([options.mainThread?.()].flat().includes(threadId) ? ["this is the user's main conversation: their main-chat messages keep coming here, and exiting starts a new one with none of this context. For a clean context, handoff instead"] : []),
              ...threadHolds(threadId, options.scheduler, options.requests, runningWork(threadId)),
            ],
            asks: () => threadAsks(threadId, options.requests),
            startMessage: () => { composing = true; ctx.composing("start"); },
            react: (messageId, emoji) => {
              return send({ type: "reaction", threadId, target: thread.origin, payload: { messageId, emoji } });
            },
            // payload.text is the placeholder an interface without stickers (web chat, console) shows instead.
            sendSticker: (fileId, emoji, replyTo) => {
              composing = false;
              return send({ type: "sticker", threadId, target: thread.origin, payload: { fileId, ...(emoji === undefined ? {} : { emoji }), ...(replyTo === undefined ? {} : { replyTo }), text: `[스티커${emoji === undefined ? "" : ` ${emoji}`}]` } });
            },
            ...(thread.origin.interface === SLACK && !idleWake
              ? {
                  sendBlocks: (blocks: Record<string, unknown>[], text: string) => {
                    composing = false;
                    return send({ type: "message", threadId, target: thread.origin, payload: { text, blocks } });
                  },
                }
              : {}),
            // With a button, payload.text carries the link too (for interfaces without buttons); Telegram sends payload.body with the button.
            markdown: thread.origin.interface === "DiscordDM" || thread.origin.interface === SLACK,
            sendMessage: (text, replyTo, button, initiative, pin, topic) => {
              // No thread sees what the others sent, so each adds "just one line" and the user gets a pile. A turn the user
              // did not start is shown the pile once before it adds to it, and judges for itself.
              if (!userSpoke && !pileShown && thread.origin.interface === TELEGRAM_DM) {
                const pile = options.transcript?.sentSinceUser?.() ?? [];
                if (pile.length > 0) {
                  pileShown = true;
                  throw Object.assign(new Error(`Not sent yet. Since the user last spoke they already got ${pile.length} message(s) from you, across threads:\n${pile.slice(-8).map((e) => `- ${e.at.slice(11, 16)}Z ${e.requestId === undefined ? "" : "[question, it asks for its answer by itself] "}${e.text.replace(/\s+/g, " ").slice(0, 160)}`).join("\n")}\nTo them these are one person talking on and on. Send only if they are waiting for this answer, must do or decide something, or would lose something by learning it later; then one sentence, not repeating the above. Progress, a finding you are already fixing, or a check that came out fine: do not send; leave it in a note or fold it into the result still to come. Calling send_message again delivers.`), { name: "PileShown" });
                }
              }
              composing = false;
              const withButton = button === undefined ? {} : { text: `${text}\n${button.url}`, body: text, button };
              const openTopic = topic === undefined || topic.trim() === "" ? {} : { openTopic: topic.trim() };
              return send({ type: "message", threadId, target: thread.origin, payload: { text, ...withButton, ...(replyTo === undefined ? {} : { replyTo }), ...(initiative === undefined ? {} : { initiative }), ...(pin === true ? { pin: true } : {}), ...openTopic } });
            },
            // To the user's other chat: the target is that chat's main thread origin; the message stays in this thread's journal.
            sendToChat: (chat, text) => {
              const target = options.chatOrigin?.(chat);
              if (target === undefined) throw new Error(`no ${chat} conversation is known yet (the user has not written there)`);
              return send({ type: "message", threadId, target, payload: { text } });
            },
            // No target: the orchestrator opens a new thread on this thread's origin, with this thread recorded as its parent.
            splitThread: (title, brief, channel, schedules, codeTasks) => {
              ctx.emit({ type: "thread.split", threadId, payload: { title, brief, ...(channel === true ? { channel: true } : {}), ...(schedules === undefined || schedules.length === 0 ? {} : { schedules }), ...(codeTasks === undefined || codeTasks.length === 0 ? {} : { codeTasks, from: threadId }) } });
            },
            // payload.text is the placeholder an interface without pinning shows instead.
            pin: (messageId, unpin) => {
              return send({ type: "pin", threadId, target: thread.origin, payload: { ...(messageId === undefined ? {} : { messageId }), ...(unpin === true ? { unpin: true } : {}), text: unpin === true ? "[고정 해제]" : "[고정]" } });
            },
            topic: (action, name) => {
              const label = action === "rename" ? `[토픽 이름: ${name ?? ""}]` : action === "close" ? "[토픽 닫음]" : "[토픽 다시 엶]";
              return send({ type: "topic", threadId, target: thread.origin, payload: { action, ...(name === undefined ? {} : { name }), text: label } });
            },
            // The origin's draft resource (mux: each thread's draft drawn side by side); an origin without one shows each update as its own message.
            progress: (text, done) => {
              ctx.activity?.({ progress: done === true ? "" : text });
              const draft = ctx.resource?.("draft");
              if (draft !== undefined) {
                if (done === true) draft.release();
                else draft.use({ text });
                return;
              }
              progressing = done !== true;
              ctx.emit({ type: "message", threadId, target: thread.origin, payload: { text, progress: { ...(done === true ? { done: true } : {}) } } });
            },
            // payload.text is the placeholder (file name and caption) an interface without file sending shows instead.
            sendFile: (file) => {
              if ((file.path === undefined) === (file.content === undefined)) throw new Error("give exactly one of path and content");
              if (file.content !== undefined && file.fileName === undefined) throw new Error("content needs a file_name");
              composing = false;
              const name = file.fileName ?? file.path?.split("/").pop() ?? "file";
              return send({ type: "file", threadId, target: thread.origin, payload: { ...file, text: `[파일 ${name}]${file.caption ? ` ${file.caption}` : ""}` } });
            },
            schedule: (spec) => {
              // A closed or mistyped thread would never fire it.
              if (spec.after !== undefined && options.threads?.list().some((t) => t.id === spec.after) !== true) throw new Error(`after: no open thread ${spec.after} (recall source threads lists them)`);
              return scheduler().add(threadId, spec);
            },
            listSchedules: (thread) => scheduler().list(thread ?? threadId),
            cancelSchedule: (id) => scheduler().cancel(threadId, id),
            runSchedule: (id) => scheduler().run?.(threadId, id) ?? false,
            pauseSchedule: (id, paused, thread) => scheduler().pause?.(thread ?? threadId, id, paused) ?? false,
            reportSchedule: (id, ok, note) => scheduler().report?.(threadId, id, ok, note) ?? false,
            listThreads,
            ...(options.threads?.busy && options.threads.close && !retiring
              ? {
                  threadHolds: (id: string) => {
                    const holds: string[] = [];
                    if (id === threadId) holds.push("this thread");
                    if (options.threads?.busy?.().has(id)) holds.push("running or queued events");
                    for (const w of runningWork(id)) holds.push(`running ${w.kind} ${w.id} (${w.title.slice(0, 80)})`);
                    const schedules = scheduler().list(id).length;
                    if (schedules > 0) holds.push(`${schedules} schedule(s)`);
                    const asked = options.requests?.all?.().filter((r) => r.threadId === id).length ?? 0;
                    if (asked > 0) holds.push(`${asked} unanswered request(s)`);
                    return holds;
                  },
                  closeThread: (id: string) => {
                    if (id === threadId) throw new Error("use exit to end this thread");
                    return options.threads?.close?.(id);
                  },
                  ...(options.threads?.markChannel ? { markChannel: options.threads.markChannel } : {}),
                  ...(options.arrangeWindows ? { arrangeWindows: (columns: Column[]) => options.arrangeWindows?.(threadId, columns) } : {}),
                  ...(options.threads?.importHistory ?{ importHistory: options.threads.importHistory } : {}),
                  ...(options.threads?.panelLoginLink ? { panelLoginLink: options.threads.panelLoginLink } : {}),
                }
              : {}),
            ...(options.threads?.inbox && !retiring ? { inbox: options.threads.inbox } : {}),
            showUi: (messages) => showSurfaces(messages, [...(thread.ui?.() ?? [])], (message) => thread.recordUi(message, event.id)),
            // Only the user talking steers a turn; schedules, deploy results and the like wait for the next one.
            // The sleep-time preparation acts on nothing outside: enforced here, not only by the prompt (a page read during it cannot talk it into sending).
            ...(isGuestOrigin(thread.origin)
              ? {
                  guest: true as const,
                  ...(String(thread.origin?.address).split(":")[1] ? { guestChannel: String(thread.origin?.address).split(":")[1] as string } : {}),
                  ...((event.payload as { askerIsOwner?: unknown } | undefined)?.askerIsOwner === true ? { guestIsOwner: true as const } : {}),
                  ...(options.openCodeChannel && !idleWake && !retiring ? codeChannelTool(event, options.openCodeChannel) : {}),
                }
              : isWorkOrigin(thread.origin) ? { work: true as const } : thread.origin?.interface === TELEGRAM_DM ? { telegram: true as const } : {}),
            ...(event.type === DRIVE_PREPARE && !compacting && !retiring ? { readOnly: "drive.prepare is read-only (the user is asleep): put the result in memory rhobot/prepared/ and an agenda item instead; the morning drive.tick brings it out" } : {}),
            ...(event.type === DRIVE_IDLE && (event.payload as { quiet?: unknown } | undefined)?.quiet === true && !compacting && !retiring ? { readOnly: "drive.idle in quiet hours is read-only (the user is asleep): put the result in memory rhobot/prepared/ or rhobot/experiments/ and an agenda item instead; the morning drive.tick brings it out" } : {}),
            ...(ctx.takeSteers && !idleWake && !retiring ? { steer: () => {
              const said = ctx.takeSteers?.(isUserTurn) ?? [];
              if (said.length > 0) userSpoke = true;
              return said.map((e) => `[event ${e.id}] ${e.type}\n${render(e.payload)}${clockFor(e)}${guideFor(e)}`);
            } } : {}),
            ...(ctx.activity && !idleWake && !retiring ? { activity: (update: { tool?: string | null; progress?: string }) => ctx.activity?.(update) } : {}),
            ...(ctx.interruptible && !idleWake && !retiring ? { interruptible: (interrupt: (() => void) | undefined) => ctx.interruptible?.(interrupt) } : {}),
            ...(options.tasks && !retiring ? { delegate: (title: string, instructions: string, fresh?: boolean, nexus?: boolean) => nexus === true ? delegate(threadId, undefined, nexusTaskAgent(), event.type, "nexus", title, instructions, true) : delegate(threadId, live?.sessionId, settings, event.type, agentId, title, instructions, fresh) } : {}),
            ...(options.withdrawRequest && !retiring ? {
              withdrawRequest: (id: string, why: string) => options.withdrawRequest!(threadId, id, why),
              openRequests: (all?: boolean) => (options.requests?.all?.() ?? []).filter((r) => (all === true || r.threadId === threadId) && !r.question.startsWith("rhobot self-deploy")).map((r) => ({ id: r.id, kind: r.kind, question: r.question, threadId: r.threadId })),
            } : {}),
            requestInput: (question) => ask("input", question),
            requestDecision: (question, choices) => ask("decision", question, choices),
            ...(selfWithdraw && !retiring ? { selfWithdraw: (requestId: string, why: string) => selfWithdraw(threadId, requestId, why) } : {}),
            ...(selfDeploy && !retiring ? { selfDeploy: (message: string, reviewReply?: string, expect?: string, ran?: string) => selfDeploy(threadId, message, (question, held) => ask("decision", question, [...DEPLOY_CHOICES], held).id, reviewReply, expect, ran) } : {}),
            // Idle work is housekeeping: the user is not part of it. exit stays: the idle prompts let the agent end a thread that is over.
            ...(idleWake ? { startMessage: () => {}, sendMessage: quiet, progress: quiet, sendFile: quiet, react: quiet, pin: quiet, topic: quiet, sendSticker: quiet, requestInput: quiet, requestDecision: quiet, showUi: quiet } : {}),
            // Judging whether to compact is not a turn for a handoff: only the idle handoff writes one.
            ...(compacting ? { handoff: () => { throw new Error("not available while judging an idle compaction: call exit if the thread is over, else answer compact"); } } : {}),
        };
        const effort = effortFor(event);
        // A btw fork can branch off this turn only from a recorded Claude session (a new session has nothing on disk yet).
        if (!idleWake && live?.sessionId !== undefined && (live.backend ?? BACKEND) === BACKEND) turning.set(threadId, { sessionId: live.sessionId, ...(settings === undefined ? {} : { agent: settings }), ...(agentId === undefined ? {} : { agentId }) });
        run = await backend.run({
          threadId,
          prompt,
          ...(effort === undefined ? {} : { effort }),
          ...(live?.sessionId === undefined ? {} : { sessionId: live.sessionId }),
          ...(settings === undefined ? {} : { agent: settings }),
          onResumable: (sessionId) => recordNew(sessionId, BACKEND),
          suspendable,
          tools,
        });
        // The judgement said the thread goes on: compact the same session, still warm in the cache.
        if (compacting && !exit && run.suspended === undefined) {
          const judged = run;
          // The judging is a model run of its own: the /compact run's stats below do not hold it.
          if (judged.stats !== undefined) options.onRunStats?.({ threadId, eventType: event.type, ...(agentId === undefined ? {} : { agent: agentId }), stats: judged.stats });
          // More than one turn means it called tools first (saved to memory); one means the summary is all that is kept.
          console.error(`idle: thread ${threadId} compacting after ${judged.stats?.numTurns ?? "?"} turns, told to keep ${compactPrompt(judged.text).length - "/compact".length} chars`);
          run = await unbroken(() => backend.run({ threadId, prompt: compactPrompt(judged.text), sessionId: judged.sessionId, ...(settings === undefined ? {} : { agent: settings }), tools }));
        }
      } catch (error) {
        // Stopped before the run even had a session: nothing was done, so the event starts over in the next process.
        if (!suspending) throw error;
        console.error(`thread ${threadId}: turn ended by the restart (${error instanceof Error ? error.message.split("\n")[0] : String(error)}); the event is redelivered`);
        ctx.suspended?.();
        return;
      } finally {
        turning.delete(threadId);
        // A turn that ends (or fails) without send_message ends the composing state.
        if (composing || progressing) ctx.composing("stop");
      }

      // Suspended for a restart: the event stays unfinished and its redelivery goes on in this session. A turn that already
      // called handoff or exit has said how it ends, so it ends that way (below) instead of being asked again.
      if (run.suspended !== undefined && handoff === undefined && !exit) {
        if (run.suspended === "clean" && !idleWake) {
          recordNew(run.sessionId, run.backend ?? BACKEND); // a backend without onResumable has not named its new session yet
          suspendedTurns.set(run.sessionId, event.id);
        }
        ctx.suspended?.();
        return;
      }

      if (compacting || run.compacted === true) sessionGuides.delete(run.sessionId);
      else if (guided.size > 0) sessionGuides.set(run.sessionId, [...guided]);
      if (run.stats !== undefined) options.onRunStats?.({ threadId, eventType: event.type, ...(agentId === undefined ? {} : { agent: agentId }), stats: run.stats });
      // A session that just retired is not observed: its size no longer matters.
      if (!(retiring && handoff !== undefined)) options.onUsage?.({ threadId, sessionId: run.sessionId, ...(run.usedTokens === undefined ? {} : { usedTokens: run.usedTokens }), ...(run.contextWindow === undefined ? {} : { contextWindow: run.contextWindow }) });

      if (handoff !== undefined) {
        // The agent is chosen before the handoff is recorded: a crash between the two leaves the old session live on a
        // changed agent, which the next event hands off by force anyway. An idle handoff keeps the agent.
        if (!retiring && need !== undefined && thread.reassignAgent) await thread.reassignAgent(need, handoff);
        thread.recordSession({ backend: BACKEND, handoff, reason: retiring ? "idle" : "agent", at: new Date().toISOString(), ...(live?.sessionId === undefined ? {} : { from: live.sessionId }) });
        // An agent's handoff is a transition mid-work, not a sleep: the new session starts now. An idle handoff is a sleep, and
        // so is one whose next steps all wait on an outside event: a session started for it would only read the document and
        // end. A handoff to another kind of agent always starts it, since that agent is wanted for work at hand.
        if (!retiring && !exit) {
          if (waitingFor === undefined || need !== undefined) options.continueAfterHandoff?.(threadId);
          else console.error(`thread ${threadId}: handed off, asleep until ${waitingFor.replace(/\s+/g, " ").slice(0, 200)}`);
        }
      } else recordNew(run.sessionId, run.backend ?? BACKEND);
      // Every `every`-th user turn of a Claude session that goes on, a fork reviews it in the background.
      if (options.review && !idleWake && !exit && handoff === undefined && (USER_TURN_EVENTS as readonly string[]).includes(event.type) && (run.backend ?? BACKEND) === BACKEND) {
        const n = (userTurns.get(threadId) ?? 0) + 1;
        userTurns.set(threadId, n);
        if (n % Math.max(1, options.review.every) === 0) review(threadId, run.sessionId, settings, event.type, agentId);
      }
      if (exit) { userTurns.delete(threadId); ctx.endThread(); }
      // Asleep with a large context: compact (or, when very large, hand off) once before the prompt cache expires. Idle work does not re-arm.
      else if (idle && !idleWake && handoff === undefined) {
        const used = run.usedTokens ?? 0;
        let base = 0;
        if (run.sessionId !== undefined && used > 0) {
          base = Math.min(sessionBase.get(run.sessionId) ?? used, used);
          sessionBase.set(run.sessionId, base);
        }
        const mode = idleModeFor(idle, used, base);
        if (mode !== undefined) {
          // Logged so the idle thresholds can be checked against real sessions (recall source log, query "idle:").
          console.log(`idle: thread ${threadId} armed ${mode} used ${used} base ${base}`);
          const timer = setTimeout(() => { idleTimers.delete(threadId); idle.wake(threadId, mode); }, idle.afterMs);
          timer.unref();
          idleTimers.set(threadId, timer);
        }
      }
    },
  };
}
