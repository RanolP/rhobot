import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Touch } from "../core/index.ts";
import type { DeliveryReceipt, Interface } from "../interfaces/interface.ts";
import { WEB_CHAT } from "../interfaces/web-chat.ts";
import type { Router } from "../router/router.ts";
import { isFrontierModel } from "../agents/agent-facts.ts";
import type { Front, FrontAnswer } from "../front/front.ts";
import { isWorkOrigin } from "../threads/origins.ts";
import { eventText } from "../memory/event-text.ts";
import type { DispatchVia } from "../router/recording.ts";
import type { ThreadContext, ThreadHandle, ThreadHandler } from "../threads/thread-handler.ts";
import { type DeliveryJournals, JsonlFile, type EventLocator, type EventRecord } from "../durable/journal.ts";
import { buildDestinations, droppable, type Destination } from "./destinations.ts";
import type { Event, EventInput, InterfaceRef } from "./event.ts";
import { Ledger } from "./ledger.ts";
import { Pipeline, type Route, type Rule } from "./pipeline.ts";
import { AsyncQueue } from "./queue.ts";
import { chatClock, OWNER_CHAT } from "./chat.ts";
import { ResourceBroker, type ResourceHandle, type ResourceSpec } from "./resources.ts";
import { createUnspecified, markUnspecified, nullSink, readUnspecified, type Parked, type Sink } from "./sinks.ts";
import { FALLBACK_AGENT, ORCHESTRATOR, placeImported, ThreadRegistry, type ThreadCause, type ThreadLogEntry, type ThreadSession } from "./threads.ts";

type ThreadLog = { open: boolean; origin: InterfaceRef; agent: string; auto?: true; session?: ThreadSession; sessions: ThreadSession[]; cause?: ThreadCause; parent?: string; log: ThreadLogEntry[]; ui: { afterEventId?: string; message: unknown }[] };
/** How many threads' records threadLog holds on to: those on a screen or at work, not every one ever listed. */
const THREAD_LOGS_KEPT = 16;

/** What the user typed in a chat: the router may not park these in Unspecified (see #route). */
const CHAT_MESSAGES = OWNER_CHAT;
/** Every way someone speaks in a chat (a Slack guest's mention too), for keeping other events out of a main conversation. */
const USER_SPEECH: ReadonlySet<string> = new Set([...OWNER_CHAT, "slack.mention"]);

/** The user speaking: a chat message, or a batch of them. */
export function isChat(event: { type: string; payload?: unknown }): boolean {
  if (USER_SPEECH.has(event.type)) return true;
  const events = event.type === "batch" ? (event.payload as { events?: unknown } | undefined)?.events : undefined;
  return Array.isArray(events) && events.some((e) => typeof e === "object" && e !== null && USER_SPEECH.has(String((e as { type?: unknown }).type)));
}
/** A thread.split event's transcript text (its payload JSON) as the purpose line the router sees: title — the brief's first line. */
export function splitPurpose(text: string): string | undefined {
  let payload: { title?: unknown; brief?: unknown };
  try {
    payload = JSON.parse(text) as { title?: unknown; brief?: unknown };
  } catch {
    return undefined;
  }
  if (typeof payload !== "object" || payload === null) return undefined;
  const title = typeof payload.title === "string" ? payload.title.trim() : "";
  const brief = typeof payload.brief === "string" ? (payload.brief.split("\n").find((l) => l.trim() !== "") ?? "").trim() : "";
  const line = [title, brief.slice(0, 240)].filter((s) => s !== "").join(" — ");
  return line === "" ? undefined : line;
}

/** How long after a thread ends a user message can still be routed back into it (offered to the router, which judges). */
const RECENTLY_ENDED_MS = 30 * 60_000;

export { ORCHESTRATOR };

/** The thread an event came from or names (a batch: its first member that names one), other than self. */
export function parentOf(event: Event, self?: string): string | undefined {
  const named = event.threadId ?? (event.type === "batch" ? ((event.payload as { events?: Event[] } | undefined)?.events ?? []).find((e) => e.threadId !== undefined)?.threadId : undefined);
  return named === undefined || named === self ? undefined : named;
}

/** The cause recorded when a thread opens for this event. */
const causeOf = (event: Event): ThreadCause => {
  const parent = parentOf(event);
  const channel = event.type === "thread.split" && (event.payload as { channel?: unknown } | undefined)?.channel === true;
  return { eventId: event.id, type: event.type, source: event.source, ...(parent === undefined ? {} : { parent }), ...(channel ? { channel: true as const } : {}) };
};

/** Source of events the orchestrator itself makes (debounce batches, merged thread inboxes); the pipeline does not see them again. */
export const PIPELINE = "Pipeline";

/** What a thread holds while it writes: a sent message or composing("stop") returns both. */
const COMPOSING_KINDS = ["typing", "draft"] as const;

export type OrchestratorOptions = {
  router: Router;
  /** The resource ledger, when the host shares it with other owners (e.g. Jira card locks); a new one otherwise. */
  resources?: ResourceBroker;
  /** Plugin interfaces as of now; read per event so hot reloads take effect immediately. */
  interfaces: () => readonly Interface[];
  /** Built-in interfaces (Console, TelegramDM); they shadow a plugin of the same name. */
  builtinInterfaces?: readonly Interface[];
  /** Runs the threads (AgentThread). Without it events routed to a thread are parked in Unspecified. */
  threadHandler?: ThreadHandler;
  /** Pipeline rules as of now (plugins, hot reloaded); read per event. Without any, every event passes. */
  rules?: () => readonly Rule[];
  unspecifiedFile: string;
  /** Holds events/, deliveries/, threads/ and archive/; survives restarts. */
  dataDir: string;
  /** Clock for the weekly event journal rotation; Date.now by default. */
  now?: () => number;
  /** Called after a thread's journals are archived, e.g. to close its open user requests. */
  onArchive?: (threadId: string) => void;
  /**
   * Agent definitions a new thread can run with. With them the router picks one (agent.choose) whenever a thread opens
   * without a given agent; without them every thread gets the fallback agent and the router is not asked.
   */
  agents?: { list(): readonly { id: string; model: string; description: string; account?: string }[]; readonly default: string; get?(id: string): unknown; gone?(id: string): boolean; modelNote?(model: string): string | undefined };
  /** Picks the agent (agent.choose) instead of router, e.g. a stronger model for this weightier call. router when absent. */
  agentRouter?: Router;
  /** The subscription's usage windows as last reported, put in agent.choose's payload (limits) so the pick weighs the quota. */
  limits?: () => readonly { type: string; percent: number; resetsAt?: string }[];
  /** The conversation archive (src/memory/transcript.ts): every event delivered to or raised by a thread, with its body. */
  transcript?: {
    record(threadId: string, direction: "in" | "out", event: Event, importedFrom?: string): void;
    /** The message ids an interface gave an out event once delivered, so a recall shows them. */
    receipt?(threadId: string, eventId: string, messageIds: number[]): void;
    /** Newest first; the router sees a thread's latest lines from it. */
    search?(q: { threadId: string; limit?: number; around?: string; radius?: number }): { at: string; direction: "in" | "out"; type: string; text: string; eventId?: string }[];
  };
  /** Each placement: which branch decided it (via) and where it went, for the route log (src/router/recording.ts). */
  onRoute?: (record: { eventId: string; type: string; source: string; via: DispatchVia; destination: string; note?: string }) => void;
  /**
   * The main session (src/front/front.ts): a user message for a thread whose turn is running gets an immediate answer from it,
   * and goes on to the worker turn unless that answer settled it. Without it the message only waits for the turn (steering).
   */
  front?: Front;
  /**
   * The user's main conversations (one per chat platform). A main conversation is where the user talks: each of its turns
   * answers them, and it never exits. The router is not offered one for anything but a chat message, so a feed item or a
   * notice cannot land in a turn that has no way to end other than speaking to the user.
   */
  mainThreads?: () => string[];
  /**
   * The main conversation on an interface whose screen is a thread's own log (the panel's web chat), where delivering a
   * message to the interface alone shows it nowhere the user looks. A chatless thread's message sent there is also
   * recorded in that conversation, so a question from a mail or feed thread reaches the user's main conversation.
   */
  mainConversationOn?: (iface: string) => string | undefined;
  /** Debounced read: a user message starting a turn waits this long (ms) for follow-ups, which join the same turn. 0 or absent: no wait. */
  chatSettleMs?: number;
  /** A thread turn that threw (its events are settled and not retried): the host may bring the work back later, e.g. after a usage limit resets. request: the turn's events as one line. A returned
   * text is told to the user where the thread lives, so a failed turn never looks like a thread that silently stopped. */
  /** userMessage: the failed turn carried a user's chat message, so the user is waiting on a reply. */
  onTurnFailed?: (failure: { threadId: string; request: string; error: unknown; userMessage: boolean }) => string | void;
  log?: (message: string) => void;
};

/** User messages the main session answers while the thread's worker turn is busy. */
// slack.mention is not here: a guest's question gets no main-session reply (it sees the user's context), only its own read-only turn.
const FRONT_EVENTS: readonly string[] = [...OWNER_CHAT];
/** Cap on how long a turn waits for the user's follow-up messages (debounced read; options.chatSettleMs is the quiet gap). */
const CHAT_SETTLE_MAX_MS = 6_000;
/** A front slower than this is skipped: the message goes to the worker as if there were no front. */
const FRONT_TIMEOUT_MS = 20_000;
/** A btw fork slower than this is given up: the message goes to the running turn instead. */
const BTW_TIMEOUT_MS = 180_000;
/** The user's message as the front reads it: a reply carries the message it points at, which is often its whole subject. */
function withReplyContext(event: Event, text: string): string {
  const replyTo = payloadOf(event)["replyTo"];
  const quoted = typeof replyTo === "object" && replyTo !== null ? (replyTo as Record<string, unknown>)["text"] : undefined;
  return typeof quoted === "string" && quoted.trim() !== "" ? `(답장 대상 메시지: ${quoted.slice(0, 600)})\n${text}` : text;
}

/** The user's rewrite of a bot message, marked "정답:" / "정답 :" at the start: feedback data for the worker, never answered by the front. */
export function isRewriteFeedback(text: string): boolean {
  return /^\s*(?:\(답장 대상:[^)]*\)\s*)?정답\s*[:：]/.test(text);
}
/** A user message within this long of the previous one to the same thread is part of a burst: the front adds no reaction to it. */
const FRONT_BURST_MS = 5_000;

/** What a thread's running turn is doing, for the main session. */
type Activity = { startedAt: number; request: string; tool?: { name: string; since: number }; progress?: string };

const payloadOf = (event: Event): Record<string, unknown> => (typeof event.payload === "object" && event.payload !== null ? (event.payload as Record<string, unknown>) : {});
const clip = (text: string, n: number) => { const flat = text.replace(/\s+/g, " ").trim(); return flat.length > n ? `${flat.slice(0, n)}…` : flat; };
/** A turn's event as one line: a user message's text, otherwise its type. */
const describeEvent = (event: Event): string => {
  if (event.type === "batch") {
    const events = payloadOf(event)["events"];
    return Array.isArray(events) ? (events as Event[]).map(describeEvent).join(" / ") : "batch";
  }
  const text = payloadOf(event)["text"];
  return typeof text === "string" && text.trim() !== "" ? `${event.type}: ${clip(text, 200)}` : event.type;
};

/** Which usage quota an agent's model draws on (as routedBackend splits them): the Gemini app, OpenAI (Codex) or Claude's plan. */
export function quotaPool(model: string, account?: string): string {
  if (/^gemini-app\b/i.test(model)) return "gemini-app";
  if (/^(gpt|codex|o\d)/i.test(model)) return "openai";
  // Each Claude account is its own plan.
  return account === undefined ? "claude" : `claude:${account}`;
}

/** The pseudo-event the router sees when it picks a new thread's agent; payload.event is the event that opens the thread. */
export const AGENT_CHOOSE = "agent.choose";

/**
 * Event loop: queue -> (pre-routed target, or router picks among threads / new thread / sinks) -> delivery.
 * What a thread raises goes to its origin interface as a message event; the Orchestrator interface (origin of threads
 * no interface started) asks the router which interface or thread gets it. A thread's ctx.emit re-enters the queue,
 * and there is deliberately no hop limit (the loop is the agentic loop).
 */
export class Orchestrator {
  readonly threads: ThreadRegistry;
  /** Who holds which interface resource (typing, draft, ...); threads take them through ctx and return them by the end of a turn. */
  readonly resources: ResourceBroker;
  readonly #events: Ledger;
  readonly deliveries: DeliveryJournals;
  readonly #dataDir: string;
  readonly #onArchive: ((threadId: string) => void) | undefined;
  readonly #unspecifiedFile: string;
  readonly #agents: OrchestratorOptions["agents"];
  readonly #transcript: OrchestratorOptions["transcript"];
  readonly #onRoute: OrchestratorOptions["onRoute"];
  /** Journal state of events replayed at startup, consumed when each is dispatched. */
  readonly #replayed = new Map<string, { destination?: string; attempts: number }>();
  /** Emitted events a thread awaits (ctx.emitDelivered): settled when the loop has dispatched them. */
  readonly #outcomes = new Map<string, { resolve: (receipt?: DeliveryReceipt) => void; reject: (error: Error) => void }>();
  /** What an interface's deliver() returned for an event (its message ids), handed to the awaiting emitDelivered. */
  readonly #receipts = new Map<string, DeliveryReceipt>();
  readonly #queue = new AsyncQueue<Event>();
  readonly #router: Router;
  readonly #agentRouter: Router;
  readonly #limits: OrchestratorOptions["limits"];
  readonly #interfaces: () => readonly Interface[];
  readonly #builtinInterfaces: readonly Interface[];
  readonly #threadHandler: ThreadHandler | undefined;
  readonly #unspecified: Sink;
  readonly #log: (message: string) => void;
  readonly #onTurnFailed: OrchestratorOptions["onTurnFailed"];
  readonly #pipeline: Pipeline;
  /** Per thread: events waiting for the thread's current turn to end; they go to its next turn as one prompt. */
  readonly #inboxes = new Map<string, { items: { event: Event; attempt: number }[] }>();
  /** Threads whose turn waits for the user's follow-up messages (debounced read): a message there joins the turn, no front answer. */
  readonly #settling = new Set<string>();
  readonly #chatSettleMs: number;
  readonly #drains = new Set<Promise<void>>();
  /** Threads the user closed while a turn ran; their drain archives them when it finishes. */
  readonly #closing = new Set<string>();
  /** Event id -> thread id for events routed to a thread and not yet finished. */
  readonly #threadOf = new Map<string, string>();
  readonly #front: Front | undefined;
  /** Per thread: when the last user message the front saw arrived (burst detection). */
  readonly #frontArrivals = new Map<string, number>();
  /** Per thread with a turn running: what it is doing (src/front). */
  readonly #activity = new Map<string, Activity>();
  /** Per thread with a turn running: how to interrupt it (the main session's stop). */
  readonly #interrupts = new Map<string, () => void>();
  /** Quota pools (quotaPool) a turn found exhausted, with when they lift: agents on them are not picked until then. */
  readonly #limitedPools = new Map<string, number>();
  /** Models the provider refused for this account (not a quota: the pool's other models still answer), until when. */
  readonly #unsupportedModels = new Map<string, number>();
  #stopped = false;
  #draining = false;
  #dispatching: Promise<boolean> | undefined;
  #pending = 0;
  #idlers: (() => void)[] = [];
  #loop: Promise<void> | undefined;
  #mainThreads: () => string[];
  #mainConversationOn: (iface: string) => string | undefined;
  /** The interface the user last spoke through; persisted so a restart keeps it. Undefined until the user first speaks. */
  #userInterface: string | undefined;

  constructor(options: OrchestratorOptions) {
    this.#chatSettleMs = options.chatSettleMs ?? 0;
    this.#mainThreads = options.mainThreads ?? (() => []);
    this.#mainConversationOn = options.mainConversationOn ?? (() => undefined);
    this.#router = options.router;
    this.#agentRouter = options.agentRouter ?? options.router;
    this.#limits = options.limits;
    this.#interfaces = options.interfaces;
    this.#builtinInterfaces = options.builtinInterfaces ?? [];
    this.#threadHandler = options.threadHandler;
    this.#unspecified = createUnspecified(options.unspecifiedFile);
    this.#unspecifiedFile = options.unspecifiedFile;
    this.#log = options.log ?? ((message) => console.error(message));
    this.#onTurnFailed = options.onTurnFailed;
    this.resources = options.resources ?? new ResourceBroker({ log: this.#log });
    this.#pipeline = new Pipeline({ rules: options.rules ?? (() => []), release: (key, events) => this.#release(key, events), log: this.#log });
    this.#agents = options.agents;
    this.#transcript = options.transcript;
    this.#onRoute = options.onRoute;
    this.#front = options.front;
    this.threads =new ThreadRegistry(join(options.dataDir, "threads"), this.#log, options.agents?.default);
    this.#dataDir = options.dataDir;
    for (const t of this.threads.list()) this.#dropGoneAgent(t.id);
    this.#userInterface = this.#readUserInterface();
    this.#readAgentLimits();
    this.#onArchive = options.onArchive;
    this.#events = new Ledger(options.dataDir, { now: options.now ?? Date.now, log: this.#log });
    this.deliveries = this.#events.deliveries;
    for (const { event, destination, attempts, children } of this.#events.unfinished()) {
      if (destination !== undefined) this.deliveries.adopt(destination, event.id, new Set(children));
      this.#replayed.set(event.id, { ...(destination === undefined ? {} : { destination }), attempts });
      this.#pending++;
      this.#queue.push(event);
    }
  }

  start(): void {
    this.#loop ??= this.#run();
  }

  /**
   * Stops taking events off the queue while submit keeps journaling them, so the next process replays what was never
   * dispatched. Resolves once the event being dispatched and every running thread turn have ended.
   */
  async drain(): Promise<void> {
    this.#draining = true;
    this.#pipeline.stop();
    for (;;) {
      const busy = [...this.#drains, ...(this.#dispatching ? [this.#dispatching.catch(() => false)] : [])];
      if (busy.length === 0) return;
      await Promise.all(busy);
      if (this.#drains.size === 0 && this.#dispatching === undefined) return;
    }
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#pipeline.stop();
    // Running thread turns may still emit into the queue, so they end before it closes.
    await Promise.all(this.#drains);
    this.#queue.close();
    await this.#loop;
    await Promise.all(this.#drains);
    this.resources.stop();
    this.#events.close();
  }

  /**
   * A debounce buffer is due: its events become one batch event, journaled in the same record that finishes them.
   * Shape: type "batch", source "Pipeline", id "batch-<first member id>", payload { key, events: Event[] } in arrival order.
   */
  #release(key: string, events: Event[]): void {
    if (this.#stopped || this.#draining) return;
    const first = events[0];
    if (!first) return;
    const batch: Event = { id: `batch-${first.id}`, type: "batch", source: PIPELINE, payload: { key, events }, createdAt: new Date().toISOString() };
    this.#events.append({ kind: "released", ids: events.map((e) => e.id), event: batch });
    this.#pending++;
    this.#queue.push(batch);
  }

  /** The Unspecified inbox: parked events nobody has handled yet, oldest first. */
  inbox(): Parked[] {
    return readUnspecified(this.#unspecifiedFile);
  }

  /**
   * A human sends a parked event to an open thread or to a new one. The event is journaled again with its new destination
   * (so a restart replays it to that thread until done), then leaves the inbox. A crash between the two repeats it in the inbox.
   * Returns the thread id.
   */
  async sendParked(id: string, to: { threadId: string } | { newThread: true }): Promise<string> {
    let parked = this.inbox().find((p) => p.event.id === id);
    if (!parked) throw new Error(`no parked event ${id}`);
    if ("threadId" in to && !this.threads.has(to.threadId)) throw new Error(`no open thread ${to.threadId}`);
    const threadId = "threadId" in to ? to.threadId : (await this.openThread({ interface: ORCHESTRATOR }, parked.event)).id;
    // The agent choice awaited the router: another send may have taken the event meanwhile.
    parked = this.inbox().find((p) => p.event.id === id);
    if (!parked) throw new Error(`no parked event ${id}`);
    const destination = `thread:${threadId}`;
    this.#events.append({ kind: "event", event: parked.event });
    this.#events.append({ kind: "routed", id, destination });
    markUnspecified(this.#unspecifiedFile, id, "send", destination);
    this.#replayed.set(id, { destination, attempts: 0 });
    this.#pending++;
    this.#queue.push(parked.event);
    return threadId;
  }

  /**
   * Opens a thread whose agent is never empty: the router's pick for the opening event, otherwise the default. No one
   * picks an agent by hand; it is always the router's choice (auto).
   */
  async openThread(origin: InterfaceRef, opening: Event | undefined, causeEvent: Event | undefined = opening) {
    const cause = causeEvent === undefined ? undefined : causeOf(causeEvent);
    const agents = this.#agents;
    if (!agents) return this.threads.open(origin, undefined, cause);
    const agent = opening ? await this.#chooseAgent(`${opening.id}.agent`, { default: agents.default, event: opening }, agents.default) : agents.default;
    return this.threads.open(origin, { agent, auto: true }, cause);
  }

  /**
   * Which thread led to this one, for the panel's thread tree: the parent recorded at open, else (threads opened before
   * causes were recorded) the thread named by the first event it received, when that body is still in the active journal.
   */
  threadParents(): Map<string, string> {
    const parents = new Map<string, string>();
    const wanted = new Map<string, string>();
    for (const t of this.threads.list()) {
      if (t.cause !== undefined) {
        if (t.cause.parent !== undefined) parents.set(t.id, t.cause.parent);
        continue;
      }
      const first = this.threads.firstIn(t.id);
      if (first !== undefined) wanted.set(first, t.id);
    }
    if (wanted.size === 0) return parents;
    for (const r of this.#events.records()) {
      const event = (r as { kind?: unknown; event?: Event }).kind === "event" ? (r as { event?: Event }).event : undefined;
      const self = event === undefined ? undefined : wanted.get(event.id);
      if (event === undefined || self === undefined) continue;
      const parent = parentOf(event, self);
      if (parent !== undefined) parents.set(self, parent);
    }
    return parents;
  }

  /**
   * A session hands off asking for another kind of agent: the router picks the next session's agent from need (what the
   * session asked for) and brief (its handoff document). Any failure keeps the current agent. Returns the agent id.
   */
  async reassignAgent(threadId: string, need: string, brief: string): Promise<string> {
    const current = this.threads.agent(threadId);
    if (current === undefined) throw new Error(`no open thread ${threadId}`);
    if (!this.#agents) return current;
    // A thread the user opened by chatting stays with the user after a handoff, so it keeps a frontier model.
    const thread = this.threads.list().find((t) => t.id === threadId);
    const conversation = thread?.cause !== undefined ? FRONT_EVENTS.includes(thread.cause.type) : thread !== undefined && /telegram|webchat/i.test(thread.origin.interface);
    const agent = await this.#chooseAgent(`${threadId}.${Date.now()}.agent`, { default: current, current, need, brief, ...(conversation ? { conversation: true } : {}) }, current);
    this.threads.setAgent(threadId, agent, true);
    return agent;
  }

  /**
   * A user's chat message reaching a thread that runs on a non-default agent: the agent was picked for the event that opened
   * the thread (a watch notice gets the cheapest model), so the router weighs again what the user now asks. Without this a
   * notice thread kept its cheap model while the router piled the user's deep requests into it. A failure keeps the agent.
   */
  async #repickForUser(threadId: string, event: Event): Promise<void> {
    const agents = this.#agents;
    if (!agents || !CHAT_MESSAGES.has(event.type)) return;
    // A thread this very message opened already had its agent picked for it.
    if (this.threads.firstIn(threadId) === undefined) return;
    const current = this.threads.agent(threadId);
    if (current === undefined || current === agents.default) return;
    const agent = await this.#chooseAgent(`${event.id}.agent`, { default: current, current, conversation: true, event }, current);
    if (agent === current) return;
    this.threads.setAgent(threadId, agent, true);
    this.#log(`thread ${threadId}: user message ${event.id} moved it from ${current} to ${agent}`);
  }

  /** Whether an agent's quota pool is known exhausted right now. */
  #limited(model: string, account?: string, now = Date.now()): boolean {
    const until = this.#limitedPools.get(quotaPool(model, account));
    const off = this.#unsupportedModels.get(model);
    return (until !== undefined && until > now) || (off !== undefined && off > now);
  }

  /** The agents whose quota is not known exhausted; all of them when every pool is. */
  #available() {
    const list = this.#agents?.list() ?? [];
    const free = list.filter((a) => !this.#limited(a.model, a.account));
    return free.length > 0 ? free : list;
  }

  /**
   * A thread's turn hit its model's usage limit: that quota pool is marked exhausted until `until`, and the thread moves to
   * an agent on another pool (the default when free). Returns the new agent, or undefined when no other pool is free.
   */
  agentLimited(threadId: string, until: number, scope: "pool" | "model" = "pool"): string | undefined {
    const agents = this.#agents;
    const current = this.threads.agent(threadId);
    if (!agents || current === undefined) return undefined;
    const list = agents.list();
    const def = list.find((a) => a.id === current);
    if (def === undefined) return undefined;
    // A refused model sets aside only itself: the same plan's other models still answer.
    if (scope === "model") this.#unsupportedModels.set(def.model, until);
    else this.#limitedPools.set(quotaPool(def.model, def.account), until);
    this.#writeAgentLimits();
    // A thread on a named account stays on that account: its work must not spill onto another account's plan.
    const free = list.filter((a) => !this.#limited(a.model, a.account) && a.account === def.account);
    const next = free.find((a) => a.id === agents.default) ?? free.find((a) => isFrontierModel(a.model)) ?? free[0];
    if (next === undefined) return undefined;
    this.threads.setAgent(threadId, next.id, true);
    this.#log(`thread ${threadId}: ${current} ${scope === "model" ? "was refused (model not offered)" : "hit its usage limit"}; moved to ${next.id}`);
    return next.id;
  }

  /** The model of a thread's agent; undefined when the thread or its agent is unknown. */
  agentModel(threadId: string): string | undefined {
    const current = this.threads.agent(threadId);
    return this.#agents?.list().find((a) => a.id === current)?.model;
  }

  /** A pool's limit lifted before the time it was marked exhausted until: its agents are offered again. */
  poolLifted(pool: string): void {
    if (!this.#limitedPools.delete(pool)) return;
    this.#writeAgentLimits();
    this.#log(`quota pool ${pool} is free again before its reset`);
  }

  /** The router picks among the agent definitions (agent.choose); one definition, an unknown answer or a failure gives fallback. */
  async #chooseAgent(stateId: string, payload: Record<string, unknown>, fallback: string): Promise<string> {
    const agents = this.#agents;
    if (!agents) return fallback;
    // An agent whose quota is exhausted cannot answer at all, so it is not offered; a fallback on one gives way to a free agent.
    let list = this.#available();
    // Whatever faces the user runs on a frontier model (Opus, Neon): smaller ones misread the user's intent. They stay
    // for spawned threads and automation.
    const opening = payload["event"];
    const openingType = typeof opening === "object" && opening !== null ? (opening as { type?: unknown }).type : undefined;
    // A thread split off (split_thread) carries a piece of the user's conversation: it messages the user, edits and deploys,
    // so it is user-facing work too. On a small model it read the brief and ended the turn without doing any of it.
    const conversational = payload["conversation"] === true || (typeof openingType === "string" && (FRONT_EVENTS.includes(openingType) || openingType === "thread.split"));
    if (conversational) {
      const frontier = list.filter((a) => isFrontierModel(a.model));
      if (frontier.length > 0) list = frontier;
    }
    // A split carries on the conversation it came from, so it opens on the default agent while that is free. Left to the
    // router it went to a Codex frontier model, which read the brief and ended its first turn without a tool call.
    if (openingType === "thread.split" && list.some((a) => a.id === agents.default)) return agents.default;
    if (!list.some((a) => a.id === fallback)) fallback = (list.find((a) => a.id === agents.default) ?? list[0])?.id ?? fallback;
    if (list.length < 2) return list[0]?.id ?? fallback;
    // A one-shot quick question (/rqq) waits on this pick before anything answers: the router call was over half its
    // latency. It is a user's turn, so the frontier fallback above is already the right agent.
    const openingPayload = typeof opening === "object" && opening !== null ? (opening as { payload?: unknown }).payload : undefined;
    if (typeof openingPayload === "object" && openingPayload !== null && (openingPayload as { oneShot?: unknown }).oneShot === true) return fallback;
    // Each criterion: the definition's own description, then what its model is good at.
    const criteria = Object.fromEntries(
      list.map((a) => {
        const note = agents.modelNote?.(a.model);
        return [a.id, `${a.description || "(설명 없음)"} [모델 ${a.model}${note === undefined ? "" : `: ${note}`}]`];
      }),
    );
    let limits: ReturnType<NonNullable<OrchestratorOptions["limits"]>> = [];
    try {
      limits = this.#limits?.() ?? [];
    } catch (error) {
      this.#log(`agent choice: limits unreadable (${error instanceof Error ? error.message : String(error)})`);
    }
    const state: Event = { id: stateId, type: AGENT_CHOOSE, source: ORCHESTRATOR, payload: limits.length === 0 ? payload : { ...payload, limits }, createdAt: new Date().toISOString() };
    try {
      const { choice } = await this.#agentRouter.choose({ state, criteria });
      if (list.some((a) => a.id === choice)) return choice;
      this.#log(`router chose unknown agent "${choice}" (${stateId}); using ${fallback}`);
    } catch (error) {
      this.#log(`agent choice failed (${stateId}): ${error instanceof Error ? error.message : String(error)}; using ${fallback}`);
    }
    return fallback;
  }

  /** A human discards a parked event: journaled as dropped, and it leaves the inbox. */
  dropParked(id: string): void {
    if (!this.inbox().some((p) => p.event.id === id)) throw new Error(`no parked event ${id}`);
    this.#events.append({ kind: "dropped", id });
    markUnspecified(this.#unspecifiedFile, id, "drop");
  }

  /** Where each of these events was routed (thread:<id>, sink:<name>, interface:<name>); an id not routed is absent. */
  destinations(ids: ReadonlySet<string>): Map<string, string> {
    return this.#events.destinations(ids);
  }

  /** The last n routed, dropped and released records of the active week file, oldest first. */
  journalTail(n: number): (Partial<EventRecord> & { kind: "routed" | "dropped" | "released" })[] {
    const kept = this.#events.records().filter((r): r is Partial<EventRecord> & { kind: "routed" | "dropped" | "released" } => r.kind === "routed" || r.kind === "dropped" || r.kind === "released");
    return kept.slice(-n);
  }

  /**
   * A thread's record for the panel, open or archived: its origin, latest session, and each journaled event with its body,
   * oldest first. Bodies come from the active and archived week files; an id found in neither is left out.
   */
  threadLog(threadId: string): ThreadLog | undefined {
    if (!/^[A-Za-z0-9_-]+$/.test(threadId)) return undefined;
    const open = this.threads.has(threadId);
    const file = join(this.#dataDir, ...(open ? ["threads"] : ["archive", "threads"]), `${threadId}.jsonl`);
    const stat = statSync(file, { throwIfNoEntry: false });
    if (stat === undefined) return undefined;
    // The panel asks for the thread on screen several times a second: an unchanged record is not read again, and of a
    // changed one only the bodies it did not hold. Both hold because records are only ever appended.
    const stamp = `${file}:${stat.mtimeMs}:${stat.size}`;
    const kept = this.#threadLogs.get(threadId);
    if (kept?.stamp === stamp && kept.shown !== undefined) return kept.shown;
    let origin: InterfaceRef = { interface: ORCHESTRATOR };
    let agent: { agent: string; auto?: true } = { agent: this.#agents?.default ?? FALLBACK_AGENT };
    let session: ThreadSession | undefined;
    // Every session the thread ran on, oldest first: a handoff or compaction rollover starts a new one, and the older turns' records stay in the old.
    const sessions: ThreadSession[] = [];
    let cause: ThreadCause | undefined;
    const refs: { eventId: string; direction: "in" | "out"; at?: EventLocator; importedFrom?: string }[] = [];
    const ui: { afterEventId?: string; message: unknown }[] = [];
    for (const r of new JsonlFile(file).read(() => {}) as Record<string, unknown>[]) {
      if ((r["kind"] === "opened" || r["kind"] === "agent") && typeof r["agent"] === "string" && r["agent"] !== "") agent = { agent: r["agent"], ...(r["auto"] === true ? { auto: true as const } : {}) };
      if (r["kind"] === "opened" && typeof r["cause"] === "object" && r["cause"] !== null) cause = r["cause"] as ThreadCause;
      if (r["kind"] === "opened" && typeof r["origin"] === "object" && r["origin"] !== null) origin = r["origin"] as InterfaceRef;
      else if (r["kind"] === "event" && typeof r["eventId"] === "string" && (r["direction"] === "in" || r["direction"] === "out")) {
        const at = r["at"] as Partial<EventLocator> | undefined;
        const located = typeof at?.week === "string" && typeof at.offset === "number" && typeof at.length === "number" ? { at: { week: at.week, offset: at.offset, length: at.length } } : {};
        refs.push({ eventId: r["eventId"], direction: r["direction"], ...located, ...(typeof r["importedFrom"] === "string" ? { importedFrom: r["importedFrom"] } : {}) });
      }
      else if (r["kind"] === "ui" && r["message"] !== undefined) ui.push({ ...(typeof r["afterEventId"] === "string" ? { afterEventId: r["afterEventId"] } : {}), message: r["message"] });
      else if (r["kind"] === "session" && typeof r["backend"] === "string") {
        session = r as unknown as ThreadSession;
        if (session.sessionId !== undefined && !sessions.some((s) => s.sessionId === session!.sessionId)) sessions.push(session);
      }
    }
    // Refs recorded with a locator read their body directly; older refs, and locators whose bytes moved, scan the week files.
    const bodies = new Map<string, Event>();
    const located = new Map<string, Event>();
    for (const r of refs) {
      if (r.at === undefined || bodies.has(r.eventId)) continue;
      const place = `${r.at.week}:${r.at.offset}:${r.at.length}:${r.eventId}`;
      const event = kept?.located.get(place) ?? this.#events.read(r.at, r.eventId);
      if (event === undefined) continue;
      bodies.set(r.eventId, event);
      located.set(place, event);
    }
    const missing = new Set(refs.map((r) => r.eventId).filter((id) => !bodies.has(id)));
    for (const [id, event] of this.#events.find(missing)) bodies.set(id, event);
    const log = placeImported(refs.flatMap((r) => {
      const event = bodies.get(r.eventId);
      return event ? [{ direction: r.direction, event, ...(r.at === undefined ? {} : { at: r.at }), ...(r.importedFrom === undefined ? {} : { importedFrom: r.importedFrom }) }] : [];
    }));
    const firstIn = log.find((l) => l.direction === "in" && l.importedFrom === undefined)?.event;
    const parent = cause !== undefined ? cause.parent : firstIn === undefined ? undefined : parentOf(firstIn, threadId);
    const shown: ThreadLog = { open, origin, ...agent, ...(session === undefined ? {} : { session }), sessions, ...(cause === undefined ? {} : { cause }), ...(parent === undefined ? {} : { parent }), log, ui };
    this.#threadLogs.delete(threadId);
    // With a body still missing it is looked for again next time.
    this.#threadLogs.set(threadId, { stamp, located, ...(refs.every((r) => bodies.has(r.eventId)) ? { shown } : {}) });
    if (this.#threadLogs.size > THREAD_LOGS_KEPT) this.#threadLogs.delete(this.#threadLogs.keys().next().value as string);
    return shown;
  }
  /** threadLog's last answers, the least recently built dropped first. */
  readonly #threadLogs = new Map<string, { stamp: string; located: Map<string, Event>; shown?: ThreadLog }>();

  /**
   * Ends an open thread on the user's say, as if its agent had called exit: archived now when idle, or once the
   * running turn (and what queued behind it) finishes. Returns undefined when no open thread has that id.
   */
  closeThread(threadId: string): "archived" | "after-turn" | undefined {
    if (!this.threads.has(threadId)) return undefined;
    if (this.#inboxes.has(threadId)) {
      this.#closing.add(threadId);
      return "after-turn";
    }
    this.archive(`thread:${threadId}`);
    return "archived";
  }

  /** Marks an open split-off thread as a standing topic channel; false when there is no such thread. */
  markChannel(threadId: string, widget?: string | null): boolean {
    return widget === undefined ? this.threads.markChannel(threadId) : this.threads.setWidget(threadId, widget);
  }

  /**
   * Copies part of one thread's history (open or archived) into another open thread: each picked entry is recorded there with
   * its own body, direction and time, marked importedFrom, and transcribed so recall finds it; the source keeps it as well.
   * Picks: eventIds, or entries whose text holds query (case-insensitive), within since/until. by: the thread asking; when the
   * target is another thread, it gets a thread.imported event with the copied lines so its session learns what came in.
   * With ask, that event carries it with the picked lines whole, for the target to act on (a follow-up the user said in the
   * wrong thread), also when the target already held the lines.
   */
  importHistory(from: string, to: string, pick: { eventIds?: string[]; query?: string; since?: string; until?: string; ask?: string }, by?: string): { imported: number; already: number; lines: string[] } {
    if (from === to) throw new Error("from and to are the same thread");
    if (!this.threads.has(to)) throw new Error(`no open thread ${to}`);
    const source = this.threadLog(from);
    if (source === undefined) throw new Error(`no thread ${from}`);
    if (pick.eventIds === undefined && pick.query === undefined && pick.since === undefined && pick.until === undefined) throw new Error("give eventIds, query, or a since/until range");
    const ids = pick.eventIds === undefined ? undefined : new Set(pick.eventIds);
    const query = pick.query?.trim().toLowerCase();
    const since = pick.since === undefined ? undefined : Date.parse(pick.since);
    const until = pick.until === undefined ? undefined : Date.parse(pick.until);
    if (Number.isNaN(since) || Number.isNaN(until)) throw new Error("since/until must be ISO times");
    // Only what the source itself said and heard: an entry it had imported stays with the thread it came from.
    const picked = source.log.filter((l) => {
      if (l.importedFrom !== undefined || l.event.type === "thread.imported") return false;
      if (ids !== undefined && !ids.has(l.event.id)) return false;
      const t = Date.parse(l.event.createdAt);
      if (since !== undefined && t < since) return false;
      if (until !== undefined && t > until) return false;
      return query === undefined || query === "" || eventText(l.event).toLowerCase().includes(query);
    });
    if (ids !== undefined) {
      const missing = [...ids].filter((id) => !picked.some((l) => l.event.id === id));
      if (missing.length > 0) throw new Error(`not in thread ${from}'s history: ${missing.join(", ")}`);
    }
    const ask = pick.ask?.trim() || undefined;
    if (ask !== undefined && to === by) throw new Error("ask is for another thread");
    if (ask !== undefined && picked.length === 0) throw new Error(`nothing in thread ${from}'s history matches; the ask was not delivered`);
    if (picked.length > 0) this.touch(to, "thread", [from]);
    let imported = 0;
    const lines: string[] = [];
    for (const l of picked) {
      const copied = !this.threads.holdsEvent(to, l.event.id) && this.threads.recordEvent(to, l.event.id, l.direction, l.at ?? this.#events.locate(l.event.id), from);
      if (copied) {
        this.#transcribe(to, l.direction, l.event, from);
        imported++;
      } else if (ask === undefined) continue;
      const text = ask === undefined ? eventText(l.event).replace(/\s+/g, " ") : eventText(l.event);
      lines.push(`${l.event.createdAt} ${l.direction === "in" ? "←" : "→"} ${l.event.type}: ${ask === undefined && text.length > 400 ? `${text.slice(0, 400)}…` : text}`);
    }
    if (ask !== undefined) {
      this.submit(ORCHESTRATOR, { type: "thread.imported", threadId: to, payload: { from, count: picked.length, lines, ask, note: "A follow-up on this thread's work, said in another thread. The lines are the original words, ask is that thread's reading of them: where they differ, follow the lines. Act on it here and report here." } });
    } else if (imported > 0 && to !== by) {
      this.submit(ORCHESTRATOR, { type: "thread.imported", threadId: to, payload: { from, count: imported, lines, note: "Earlier conversation copied into this thread's history so it is shown and recalled here; context only, no reply is needed." } });
    }
    return { imported, already: picked.length - imported, lines };
  }

  /**
   * Reopens an ended thread the user wrote into: it is open again under the same id with its history, and its next event
   * resumes the session it ended in (the backend compacts it when it is long). False when no archived thread has that id.
   */
  reviveThread(threadId: string): boolean {
    if (this.threads.has(threadId)) return true;
    const revived = this.threads.revive(threadId, join(this.#dataDir, "archive", "threads"), this.#log);
    if (revived) {
      this.#log(`thread ${threadId} reopened`);
      this.#dropGoneAgent(threadId);
    }
    return revived;
  }

  /**
   * A thread recorded on an agent whose definition is gone already runs on the default (AgentCatalog.resolve): its record
   * says so too, or the panel keeps naming a model that no longer exists and agentLimited cannot move the thread.
   */
  #dropGoneAgent(threadId: string): void {
    const agents = this.#agents;
    const current = this.threads.agent(threadId);
    if (agents?.gone === undefined || current === undefined || !agents.gone(current)) return;
    this.threads.setAgent(threadId, agents.default, true);
    this.#log(`thread ${threadId}: agent ${current} no longer exists; moved to ${agents.default}`);
  }

  /** An ended thread's row as read from its log; its file moves only when it is reopened and ends again. */
  readonly #endedRows = new Map<string, { id: string; origin: InterfaceRef; agent?: string; parent?: string; causeType?: string; channel?: true; endedAt: string }>();

  #endedFiles: { dirMs: number; files: { id: string; endedAt: string }[] } | undefined;

  /** Archived threads, most recently ended first, for the panel: the last n, and every one that ended within withinMs (a busy day ends more than n). */
  endedThreads(n: number, withinMs = 0): { id: string; origin: InterfaceRef; agent?: string; parent?: string; causeType?: string; channel?: true; endedAt: string }[] {
    const dir = join(this.#dataDir, "archive", "threads");
    const stat = statSync(dir, { throwIfNoEntry: false });
    if (stat === undefined) return [];
    // The panel asks several times a second. An archived file is never written, only moved in or out, which moves the directory's own time.
    if (this.#endedFiles?.dirMs !== stat.mtimeMs) {
      const files = readdirSync(dir)
        .filter((name) => name.endsWith(".jsonl"))
        .map((name) => ({ id: name.slice(0, -".jsonl".length), endedAt: statSync(join(dir, name)).mtime.toISOString() }))
        .sort((a, b) => b.endedAt.localeCompare(a.endedAt));
      this.#endedFiles = { dirMs: stat.mtimeMs, files };
    }
    return this.#endedFiles.files
      .filter((t, i) => i < n || Date.now() - Date.parse(t.endedAt) < withinMs)
      .map((t) => {
        const had = this.#endedRows.get(t.id);
        if (had?.endedAt === t.endedAt) return had;
        const log = this.threadLog(t.id);
        const row = { ...t, origin: log?.origin ?? { interface: ORCHESTRATOR }, ...(log ? { agent: log.agent } : {}), ...(log?.parent === undefined ? {} : { parent: log.parent }), ...(log?.cause === undefined ? {} : { causeType: log.cause.type }), ...(log?.cause?.channel === true ? { channel: true as const } : {}) };
        this.#endedRows.set(t.id, row);
        return row;
      });
  }

  /**
   * Takes an event in. It is on disk when this returns, so an interface tells its source that the message arrived only after
   * that; one the source hands over again meanwhile (the same input.id) is not taken twice, and gets the event of the first time.
   */
  submit(source: string, input: EventInput): Event {
    if (input.id === undefined) return this.#enter(source, input, randomUUID());
    if (input.id.includes(".")) throw new Error(`event id ${input.id}: "." is kept for what handling an event makes`);
    return this.known(input.id) ?? this.#enter(source, input, input.id);
  }

  /** The event that came in under this id, if one did. */
  known(id: string): Event | undefined {
    return this.#events.known(id);
  }

  /** Writes down that a thread read these: the names only, never what they said. */
  touch(thread: string, kind: Touch["kind"], names: readonly string[]): void {
    const at = Date.now();
    this.#events.touch([...new Set(names)].map((name) => ({ thread, kind, name, at })));
  }

  /** What a thread reads with an event: where it came from (a batch: each of its events), and the thread whose words it carries. */
  #touchEvent(threadId: string, event: Event): void {
    const inside = event.type === "batch" ? (payloadOf(event)["events"] as Event[] | undefined) : undefined;
    const events = inside ?? [event];
    this.touch(threadId, "source", events.map((e) => e.source));
    this.touch(threadId, "thread", events.flatMap((e) => parentOf(e, threadId) ?? []));
  }

  #makeEvent(source: string, input: EventInput, id: string): Event {
    return {
      id,
      type: input.type,
      source,
      payload: input.payload,
      ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
      ...(input.target === undefined ? {} : { target: input.target }),
      createdAt: new Date().toISOString(),
    };
  }

  #settle(): void {
    this.#pending--;
    if (this.#pending === 0) for (const resolve of this.#idlers.splice(0)) resolve();
  }

  /** Plugins first, then built-ins, so a plugin cannot take over a built-in's name. */
  #interfaceMap(): Map<string, Interface> {
    const map = new Map<string, Interface>();
    for (const iface of [...this.#interfaces(), ...this.#builtinInterfaces]) map.set(iface.name, iface);
    return map;
  }

  async #choose(event: Event, forMessage: boolean, note: (text: string) => void = () => {}): Promise<Destination | undefined> {
    const built = buildDestinations({
      sinks: droppable(event) ? [this.#unspecified, nullSink] : [this.#unspecified],
      threads: this.threads.list(),
      ...(forMessage ? { interfaces: [...this.#interfaceMap().values()] } : {}),
      describeThread: (thread) => this.#threadContext(thread.id),
    });
    // A user message may answer a thread that just ended (it asked something, then exited). Offered among the options, the
    // router can send the answer back there instead of gluing it onto an unrelated open thread; picking one reopens it.
    const byLabel = new Map(built.byLabel);
    const criteria: Record<string, string | null> = { ...built.criteria };
    const ended = new Set<string>();
    // A conversation (the main one, or any thread the user's speech opened) takes only the user's speech; notices go to
    // event threads, which tell the user themselves when it matters.
    if (!isChat(event)) {
      const conversations = new Set(this.#mainThreads());
      for (const t of this.threads.list()) if (t.cause !== undefined && isChat(t.cause)) conversations.add(t.id);
      for (const id of conversations) {
        byLabel.delete(`thread:${id}`);
        delete criteria[`thread:${id}`];
      }
    }
    if (CHAT_MESSAGES.has(event.type)) {
      const since = Date.now() - RECENTLY_ENDED_MS;
      for (const t of this.endedThreads(3)) {
        if (Date.parse(t.endedAt) < since || this.threads.has(t.id)) continue;
        const label = `thread:${t.id}`;
        const extra = this.#threadContext(t.id);
        ended.add(label);
        byLabel.set(label, { kind: "thread", threadId: t.id });
        criteria[label] = `방금(${t.endedAt}) 닫힌 스레드 ${t.id}. 이 메시지가 그 대화에 이어지는 말(그 스레드의 마지막 물음에 대한 답 등)이면 고른다; 고르면 다시 열린다${extra ? `\n${extra}` : ""}`;
      }
    }
    try {
      const { choice } = await this.#router.choose({ state: event, criteria });
      if (ended.has(choice) && !this.reviveThread(choice.slice("thread:".length))) {
        note(`could not reopen ${choice}`);
        return undefined;
      }
      if (ended.has(choice)) note(`reopened ${choice}`);
      const destination = byLabel.get(choice);
      if (!destination) {
        this.#log(`router chose unknown destination "${choice}" for event ${event.id}`);
        note(`unknown choice "${choice}"`);
      }
      return destination;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#log(`router failed for event ${event.id}: ${message}`);
      note(`router failed: ${message.slice(0, 300)}`);
      return undefined;
    }
  }

  /**
   * What the router needs to tell one thread of the same chat from another: when it last moved, whether a turn is running or
   * queued, and its latest conversation lines. Without it the router saw only id, start time and origin, and guessed.
   */
  #threadContext(threadId: string): string | undefined {
    const parts: string[] = [];
    const purpose = this.#splitPurpose(threadId);
    if (purpose !== undefined) parts.push(`맡은 일: ${purpose}`);
    const last = this.threads.lastActivity(threadId);
    if (last !== undefined) parts.push(`마지막 활동 ${last}`);
    if (this.busyThreads().has(threadId)) parts.push("지금 턴을 처리 중이거나 이벤트가 대기 중");
    try {
      const recent = (this.#transcript?.search?.({ threadId, limit: 12 }) ?? [])
        .filter((e) => e.text.trim() !== "" && e.type !== "reaction" && e.type !== "pin")
        .slice(0, 4)
        .reverse()
        .map((e) => `  ${e.direction === "in" ? "←" : "→"} [${e.type}] ${e.text.replace(/\s+/g, " ").slice(0, 160)}`);
      if (recent.length > 0) parts.push(`최근 대화(오래된 것부터):\n${recent.join("\n")}`);
    } catch (error) {
      this.#log(`thread context ${threadId}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return parts.length > 0 ? parts.join("; ") : undefined;
  }

  /**
   * A thread split off with a title and brief (a standing channel, a carved-out job) keeps that purpose for its whole life,
   * but its split event scrolls out of the latest lines after a few turns; without it the router stops recognising the
   * channel and scatters the events it was opened for. Title plus the brief's first line.
   */
  #splitPurpose(threadId: string): string | undefined {
    const cause = this.threads.list().find((t) => t.id === threadId)?.cause;
    if (cause?.type !== "thread.split") return undefined;
    try {
      const entry = this.#transcript?.search?.({ threadId, around: cause.eventId, radius: 0 })?.find((e) => e.eventId === cause.eventId);
      return entry === undefined ? undefined : splitPurpose(entry.text);
    } catch (error) {
      this.#log(`thread purpose ${threadId}: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  /** The route log is a convenience: a failing callback is logged, never fails the dispatch. */
  #traceRoute(event: Event, via: DispatchVia, destination: string, note: string | undefined): void {
    try {
      this.#onRoute?.({ eventId: event.id, type: event.type, source: event.source, via, destination, ...(note === undefined ? {} : { note }) });
    } catch (error) {
      this.#log(`route trace ${event.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  #interfaceDestination(name: string, address: unknown): Destination | undefined {
    const iface = this.#interfaceMap().get(name);
    if (!iface) return undefined;
    const resolved = address ?? iface.defaultAddress;
    return { kind: "interface", iface, ...(resolved === undefined ? {} : { address: resolved }) };
  }

  /** The interface that submitted or emitted the event starts the thread's origin; any other source (an observer) leaves it with the Orchestrator. */
  #originOf(event: Event): InterfaceRef {
    const iface = this.#interfaceMap().get(event.source);
    if (!iface) return { interface: ORCHESTRATOR };
    const address = iface.addressOf?.(event);
    return { interface: iface.name, ...(address === undefined ? {} : { address }) };
  }

  /**
   * Exhausted pools and refused models survive a restart: kept only in memory, a deploy forgot a refused model and the router
   * sent every new thread back to it, each turn failing once before moving.
   */
  #readAgentLimits(): void {
    try {
      const parsed = JSON.parse(readFileSync(join(this.#dataDir, "agent-limits.json"), "utf8")) as { pools?: Record<string, unknown>; models?: Record<string, unknown> };
      const now = Date.now();
      for (const [into, from] of [[this.#limitedPools, parsed.pools], [this.#unsupportedModels, parsed.models]] as const)
        for (const [key, until] of Object.entries(from ?? {})) if (typeof until === "number" && until > now) into.set(key, until);
    } catch {
      // No file yet, or unreadable: nothing is set aside.
    }
  }

  #writeAgentLimits(): void {
    const now = Date.now();
    const live = (map: Map<string, number>) => Object.fromEntries([...map].filter(([, until]) => until > now));
    const file = join(this.#dataDir, "agent-limits.json");
    try {
      writeFileSync(`${file}.tmp`, JSON.stringify({ pools: live(this.#limitedPools), models: live(this.#unsupportedModels) }));
      renameSync(`${file}.tmp`, file);
    } catch (error) {
      this.#log(`agent limits: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  #readUserInterface(): string | undefined {
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(this.#dataDir, "user-interface.json"), "utf8"));
      const name = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>)["interface"] : undefined;
      return typeof name === "string" ? name : undefined;
    } catch {
      return undefined;
    }
  }

  /** An event an interface (not the Orchestrator) submitted is the user speaking there; their later unaddressed messages go back there. */
  #noteUserInterface(event: Event): void {
    if (event.source === ORCHESTRATOR || event.source === this.#userInterface) return;
    const iface = this.#interfaceMap().get(event.source);
    if (iface === undefined || iface.addressedOnly === true) return;
    this.#userInterface = event.source;
    const file = join(this.#dataDir, "user-interface.json");
    try {
      writeFileSync(`${file}.tmp`, JSON.stringify({ interface: event.source }));
      renameSync(`${file}.tmp`, file);
    } catch (error) {
      this.#log(`user interface: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  #enter(source: string, input: EventInput, id: string): Event {
    const event = this.#makeEvent(source, input, id);
    this.#events.append({ kind: "event", event });
    this.#pending++;
    this.#queue.push(event);
    return event;
  }

  /** Resolves when every submitted event, including ones threads emitted meanwhile, has been handled. */
  idle(): Promise<void> {
    if (this.#pending === 0) return Promise.resolve();
    return new Promise((resolve) => this.#idlers.push(resolve));
  }

  /** Threads with an event queued or a turn running. */
  busyThreads(): Set<string> {
    return new Set([...this.#inboxes.keys(), ...this.#threadOf.values()]);
  }

  async #run(): Promise<void> {
    for await (const event of this.#queue) {
      // Draining: the event stays journaled, unsettled, for the next process to replay.
      // A turn awaiting its delivery goes on at once: it is journaled, and waiting here held the drain up to its cap.
      const outcome = this.#outcomes.get(event.id);
      this.#outcomes.delete(event.id);
      if (this.#draining) {
        outcome?.resolve(undefined);
        continue;
      }
      // A thread delivery settles when its turn ends, not when the loop moves on.
      let deferred = false;
      try {
        const dispatching = this.#dispatch(event);
        this.#dispatching = dispatching;
        deferred = await dispatching;
        outcome?.resolve(this.#receipts.get(event.id));
      } catch (error) {
        this.#log(`event ${event.id} (${event.type}) failed: ${error instanceof Error ? error.stack : String(error)}`);
        outcome?.reject(error instanceof Error ? error : new Error(String(error)));
      } finally {
        this.#dispatching = undefined;
        this.#receipts.delete(event.id);
        if (!deferred) {
          this.#threadOf.delete(event.id);
          this.#settle();
        }
      }
    }
  }

  /** Resolves true when the event went to a thread inbox, whose turn settles it. */
  async #dispatch(event: Event): Promise<boolean> {
    const replay = this.#replayed.get(event.id);
    this.#replayed.delete(event.id);
    this.#noteUserInterface(event);
    // Rules come before the router. An event already routed before a restart, and the orchestrator's own batches, skip them.
    let ruled: Route | undefined;
    if (replay?.destination === undefined && event.source !== PIPELINE) {
      const verdict = this.#pipeline.accept(event);
      if (verdict === "drop") {
        this.#events.append({ kind: "dropped", id: event.id });
        this.#traceRoute(event, "rule", "dropped", undefined);
        return false;
      }
      if (verdict === "held") {
        this.#traceRoute(event, "rule", "held", "debounce buffer; released later as a batch");
        return false;
      }
      if (typeof verdict === "object") ruled = verdict.route;
    }
    if (ruled !== undefined && "notice" in ruled) {
      this.#traceRoute(event, "notice", `sink:${nullSink.name}`, undefined);
      await this.#notice(event, ruled);
      return false;
    }
    let destination: Destination | undefined;
    let via: DispatchVia;
    let note: string | undefined;
    if (replay?.destination !== undefined) {
      via = "replay";
      destination = this.#decode(replay.destination, event);
      if (!destination) {
        this.#log(`recorded destination "${replay.destination}" for event ${event.id} is gone`);
        note = `recorded destination ${replay.destination} is gone`;
      }
    } else if (event.type === "thread.split" && event.source === this.#threadHandler?.name && event.threadId !== undefined && this.threads.has(event.threadId)) {
      // A thread splitting off work: a new thread on its origin; causeOf records the splitting thread as parent.
      via = "rule";
      note = "split from its thread";
      destination = { kind: "new-thread", origin: this.threads.origin(event.threadId) ?? this.#originOf(event) };
    } else if (ruled !== undefined && "newThread" in ruled) {
      via = "rule";
      destination = { kind: "new-thread", origin: ruled.newThread };
    } else if (ruled !== undefined && "thread" in ruled && this.threads.has(ruled.thread)) {
      via = "rule";
      destination = { kind: "thread", threadId: ruled.thread };
    } else if (event.target !== undefined && event.target.interface !== ORCHESTRATOR) {
      via = "target";
      destination = this.#interfaceDestination(event.target.interface, event.target.address);
      if (!destination) {
        this.#log(`event ${event.id} targets unknown interface "${event.target.interface}"`);
        note = `unknown interface ${event.target.interface}`;
      }
    } else if (
      event.target?.interface === ORCHESTRATOR &&
      event.source === this.#threadHandler?.name &&
      this.#userInterface !== undefined &&
      this.#interfaceMap().get(this.#userInterface)?.addressedOnly !== true &&
      (destination = this.#interfaceDestination(this.#userInterface, undefined)) !== undefined
    ) {
      // A thread no interface started (drive, rss, schedule) speaks to the user where they last spoke. The router used to pick
      // the interface here: ~6s on the serial loop per send, and now and then it dropped what the worker meant to send.
      via = "rule";
      note = "user's last interface";
      // Where the interface's screen is a thread log, the message must also land in the main conversation the user reads.
      const main = this.#mainConversationOn(this.#userInterface);
      if (main !== undefined && main !== event.threadId && this.threads.has(main)) {
        this.threads.recordEvent(main, event.id, "out", this.#events.locate(event.id));
        this.#transcribe(main, "out", event);
        note = `${note}; shown in main conversation ${main}`;
      }
    } else if (event.threadId !== undefined && event.source !== this.#threadHandler?.name && this.threads.has(event.threadId)) {
      // An external source (scheduler, an answered request) that names an open thread reaches it without asking the router.
      via = "threadId";
      destination = { kind: "thread", threadId: event.threadId };
    } else {
      // A message for the Orchestrator interface is placed among the interfaces; any other event among threads and sinks.
      via = "router";
      if (ruled !== undefined && "thread" in ruled) note = `rule named closed thread ${ruled.thread}`;
      else if (event.threadId !== undefined && event.source !== this.#threadHandler?.name) note = `named thread ${event.threadId} is not open`;
      destination = await this.#choose(event, event.target !== undefined, (text) => { note = note === undefined ? text : `${note}; ${text}`; });
      // The user's own chat message is never parked: parked, it vanished unanswered (the inbox held days-old messages). A new
      // thread answers it and can recall the context the router could not pin down.
      if (CHAT_MESSAGES.has(event.type) && (destination === undefined || (destination.kind === "sink" && destination.sink === this.#unspecified))) {
        destination = { kind: "new-thread" };
        note = note === undefined ? "user message not parked" : `${note}; user message not parked`;
      }
    }
    // An event nobody can place goes to a human, never silently away.
    destination ??= { kind: "sink", sink: this.#unspecified };
    // A new thread is opened before the record, so the recorded destination names a concrete thread.
    if (destination.kind === "new-thread") {
      destination = { kind: "thread", threadId: (await this.openThread(destination.origin ?? this.#originOf(event), event)).id };
      note = note === undefined ? "new thread" : `${note}; new thread`;
    }
    if (replay?.destination === undefined) {
      this.#events.append({ kind: "routed", id: event.id, destination: this.#encode(destination) });
    }
    this.#traceRoute(event, via, this.#encode(destination), note);
    return this.#deliver(destination, event, (replay?.attempts ?? 0) + 1);
  }

  /**
   * A rule's notice: the event itself goes to the Null sink (journaled done, so a restart does not repeat it) and a new thread
   * with the notice's origin gets the text as its own outgoing message. No agent turn runs; a reply in that thread starts one.
   */
  async #notice(event: Event, route: { notice: string; origin: InterfaceRef }): Promise<void> {
    const label = `sink:${nullSink.name}`;
    this.#events.append({ kind: "routed", id: event.id, destination: label });
    await this.#journaled(label, event, 1, () => nullSink.receive(event));
    const thread = await this.openThread(route.origin, undefined, event);
    const id = `${event.id}.notice`;
    const notice = this.#enter(this.#threadHandler?.name ?? ORCHESTRATOR, { type: "message", threadId: thread.id, target: route.origin, payload: { text: route.notice } }, id);
    this.threads.recordEvent(thread.id, id, "out", this.#events.locate(id));
    this.#transcribe(thread.id, "out", notice);
  }

  /** An open thread says something that code wrote: it is that thread's own message, and no agent turn runs. False when it is not open. */
  say(threadId: string, payload: { text: string } & Record<string, unknown>): boolean {
    const target = this.threads.origin(threadId);
    if (target === undefined) return false;
    const event = this.#enter(this.#threadHandler?.name ?? ORCHESTRATOR, { type: "message", threadId, target, payload }, randomUUID());
    this.threads.recordEvent(threadId, event.id, "out", this.#events.locate(event.id));
    this.#transcribe(threadId, "out", event);
    return true;
  }

  /** The archive is a convenience: a failure to write it is logged, never fails the delivery. */
  #transcribe(threadId: string, direction: "in" | "out", event: Event, importedFrom?: string): void {
    try {
      this.#transcript?.record(threadId, direction, event, importedFrom);
    } catch (error) {
      this.#log(`transcript ${threadId} ${event.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  #encode(destination: Destination): string {
    switch (destination.kind) {
      case "interface": return `interface:${destination.iface.name}`;
      case "sink": return `sink:${destination.sink.name}`;
      case "thread": return `thread:${destination.threadId}`;
      case "new-thread": throw new Error("new-thread is resolved before it is recorded");
    }
  }

  #decode(recorded: string, event: Event): Destination | undefined {
    if (recorded.startsWith("interface:")) {
      const name = recorded.slice("interface:".length);
      return this.#interfaceDestination(name, event.target?.interface === name ? event.target.address : undefined);
    }
    if (recorded.startsWith("sink:")) {
      const name = recorded.slice("sink:".length);
      const sink = [this.#unspecified, nullSink].find((s) => s.name === name);
      return sink ? { kind: "sink", sink } : undefined;
    }
    const threadId = recorded.slice("thread:".length);
    return recorded.startsWith("thread:") && this.threads.has(threadId) ? { kind: "thread", threadId } : undefined;
  }

  async #deliver(destination: Destination, event: Event, attempt: number): Promise<boolean> {
    const label = this.#encode(destination);
    switch (destination.kind) {
      case "interface": {
        const { iface, address } = destination;
        // The Orchestrator interface's pick replaces the target, so the interface sees itself as the recipient.
        const delivered: Event = { ...event, target: { interface: iface.name, ...(address === undefined ? {} : { address }) } };
        try {
          await this.#journaled(label, delivered, attempt, async () => {
            const receipt = await iface.deliver(delivered, { attempt, ...(address === undefined ? {} : { address }) });
            if (receipt === undefined || receipt === null) return;
            this.#receipts.set(event.id, receipt);
            if (event.threadId !== undefined && receipt.messageIds !== undefined && receipt.messageIds.length > 0) {
              try {
                this.#transcript?.receipt?.(event.threadId, event.id, receipt.messageIds);
              } catch (error) {
                this.#log(`transcript receipt ${event.id}: ${error instanceof Error ? error.message : String(error)}`);
              }
            }
          });
        } finally {
          // A thread's sent message (anything but a reaction) ends its composing state there: its typing and draft are returned.
          // The main session's answer is not the worker's: the worker keeps its typing and draft.
          if (event.threadId !== undefined && event.type !== "reaction" && event.type !== "pin" && payloadOf(event)["front"] !== true) {
            for (const kind of COMPOSING_KINDS) this.#resourceHandle({ interface: iface.name, ...(address === undefined ? {} : { address }) }, event.threadId, kind)?.release();
          }
        }
        return false;
      }
      case "sink":
        await this.#journaled(label, event, attempt, () => destination.sink.receive(event));
        return false;
      case "thread": {
        const { threadId } = destination;
        if (attempt === 1) await this.#repickForUser(threadId, event);
        this.threads.recordEvent(threadId, event.id, "in", this.#events.locate(event.id));
        if (attempt === 1) this.#touchEvent(threadId, event);
        this.#threadOf.set(event.id, threadId);
        const delivered: Event = { ...event, threadId };
        this.#transcribe(threadId, "in", delivered);
        if (!this.#threadHandler) {
          this.#log(`no thread handler: event ${event.id} for thread ${threadId} parked in Unspecified`);
          await this.#journaled(label, delivered, attempt, () => this.#unspecified.receive(delivered));
          return false;
        }
        // Main/worker split: a user message for a thread whose turn runs gets the main session's immediate answer first.
        const text = payloadOf(delivered)["text"];
        // A thread still settling (its turn waits for the user's follow-up messages) takes the message into the same turn instead.
        // A "정답:" message is the user's rewrite of a bot message (training data, not conversation): no quick answer, the worker takes it.
        // Idle threads too: the user gets an answer in seconds instead of waiting for a worker turn to start and think.
        // A redelivery (attempt > 1) was already with the worker when a restart cut it: a second quick answer would repeat the
        // first, or settle the message and drop the cut work for good.
        if (this.#front && attempt === 1 && !this.#settling.has(threadId) && FRONT_EVENTS.includes(delivered.type) && typeof text === "string" && text.trim() !== "" && !isRewriteFeedback(text)) {
          // The main session owns the conversation: it answers first and hands the worker only what needs work.
          const fronted = this.#fronted(threadId, label, delivered, attempt, text).finally(() => this.#drains.delete(fronted));
          this.#drains.add(fronted);
          return true;
        }
        this.#enqueueForThread(threadId, label, delivered, attempt);
        return true;
      }
      case "new-thread":
        throw new Error("new-thread is resolved before delivery");
    }
  }

  /**
   * holder's handle on a resource of the interface at address. An interface without resources.typing but with the legacy
   * composing() gets a shared typing resource that calls it on the first take and the last return.
   */
  #resourceHandle(ref: InterfaceRef, holder: string, kind: string): ResourceHandle | undefined {
    if (ref.interface === ORCHESTRATOR) return undefined;
    const iface = this.#interfaceMap().get(ref.interface);
    if (!iface) return undefined;
    let spec: ResourceSpec | undefined = iface.resources?.[kind];
    if (spec === undefined && kind === "typing" && iface.composing) {
      const composing = iface.composing.bind(iface);
      spec = { policy: "shared", render: (address, holdings) => composing(holdings.length > 0 ? "start" : "stop", address) };
    }
    return spec === undefined ? undefined : this.resources.handle(ResourceBroker.key(iface.name, ref.address, kind), spec, ref.address, holder);
  }

  /** Ephemeral and direct: not an event, never journaled or retried. Stop also takes down the thread's draft. */
  #composing(origin: InterfaceRef, threadId: string, state: "start" | "stop"): void {
    if (state === "start") {
      this.#resourceHandle(origin, threadId, "typing")?.use();
      return;
    }
    for (const kind of COMPOSING_KINDS) this.#resourceHandle(origin, threadId, kind)?.release();
  }

  /**
   * The main session's turn on a user message that came in while the thread's worker turn runs: its reply and reaction go out
   * at once; the message then goes to the worker's inbox (steered into the running turn, or the next) carrying payload.front,
   * unless the answer settled it. A failing or slow front forwards the message untouched.
   */
  async #fronted(threadId: string, label: string, event: Event, attempt: number, text: string): Promise<void> {
    // A burst (forwarded links, pasted news, one after another) gets no per-message reaction: a 👌 on each of them is noise.
    const arrived = Date.now();
    const previous = this.#frontArrivals.get(threadId);
    this.#frontArrivals.set(threadId, arrived);
    const inBurst = previous !== undefined && arrived - previous < FRONT_BURST_MS;
    let answer: FrontAnswer | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const front = this.#front;
      if (front) {
        answer = await Promise.race([
          front({ threadId, message: withReplyContext(event, text), status: this.#statusLine(threadId), recent: this.#recentLines(threadId, 10), ...(isWorkOrigin(this.threads.origin(threadId)) ? { work: true } : {}) }),
          new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), FRONT_TIMEOUT_MS); }),
        ]);
        if (answer === undefined) this.#log(`front for ${event.id} timed out; forwarded`);
        else if (inBurst && answer.react !== "") answer = { ...answer, react: "" };
      }
    } catch (error) {
      this.#log(`front for ${event.id} failed; forwarded: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      clearTimeout(timer);
    }
    const origin = this.threads.origin(threadId) ?? { interface: ORCHESTRATOR };
    const messageId = payloadOf(event)["messageId"];
    // The web chat gives its messages no id of their own: there the reaction names the message's event, which the panel draws it on.
    const reactTo = typeof messageId === "number" || typeof messageId === "string" ? messageId : origin.interface === WEB_CHAT ? event.id : undefined;
    // A reaction that cannot be shown was not made: the worker must not read it as "already acknowledged".
    if (answer !== undefined && reactTo === undefined) answer = { ...answer, react: "" };
    const say = (suffix: string, input: EventInput) => {
      const id = `${event.id}.${suffix}`;
      const out = this.#enter(this.#threadHandler?.name ?? ORCHESTRATOR, input, id);
      this.threads.recordEvent(threadId, id, "out", this.#events.locate(id));
      this.#transcribe(threadId, "out", out);
    };
    try {
      if (answer !== undefined && answer.react !== "") {
        say("front-react", { type: "reaction", threadId, target: origin, payload: { messageId: reactTo, emoji: answer.react, front: true } });
      }
      if (answer !== undefined && answer.reply !== "") {
        say("front", { type: "message", threadId, target: origin, payload: { text: answer.reply, ...(typeof messageId === "number" ? { replyTo: messageId } : {}), front: true } });
      }
    } catch (error) {
      this.#log(`front reply for ${event.id} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Stop: interrupt the worker first, so the message cannot be steered into the turn being cut; it then starts the next turn.
    const interrupt = answer?.stop === true ? this.#interrupts.get(threadId) : undefined;
    if (interrupt) {
      this.#interrupts.delete(threadId);
      try {
        interrupt();
      } catch (error) {
        this.#log(`interrupt of ${threadId} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    // A side question while the worker's turn runs: a fork of that turn answers it, and the turn goes on undisturbed.
    // No fork, a decline, a failure or a timeout leaves it forwarded as before, so the message is never lost.
    let aside: string | undefined;
    const handler = this.#threadHandler;
    if (answer?.btw === true && interrupt === undefined && this.#activity.has(threadId) && handler?.aside) {
      try {
        aside = await Promise.race([
          handler.aside(threadId, withReplyContext(event, text)),
          new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), BTW_TIMEOUT_MS); }),
        ]);
      } catch (error) {
        this.#log(`btw for ${event.id} failed; forwarded: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        clearTimeout(timer);
      }
      if (aside !== undefined) {
        try {
          say("btw", { type: "message", threadId, target: origin, payload: { text: aside, ...(typeof messageId === "number" ? { replyTo: messageId } : {}), front: true } });
        } catch (error) {
          this.#log(`btw reply for ${event.id} failed; forwarded: ${error instanceof Error ? error.message : String(error)}`);
          aside = undefined;
        }
      }
    }
    this.#traceRoute(event, "front", `thread:${threadId}`, answer === undefined ? "front skipped" : interrupt ? "front stopped the worker; forwarded" : aside !== undefined ? "front answered it aside (btw)" : answer.forward ? "front answered; forwarded to worker" : "front settled it");
    if (aside === undefined && (answer === undefined || answer.forward)) {
      const said = answer !== undefined && (answer.reply !== "" || answer.react !== "" || interrupt !== undefined);
      const forwarded: Event = said ? { ...event, payload: { ...payloadOf(event), front: { ...(answer?.reply ? { reply: answer.reply } : {}), ...(answer?.react ? { react: answer.react } : {}), ...(interrupt ? { stopped: true } : {}) } } } : event;
      this.#enqueueForThread(threadId, label, forwarded, attempt);
      return;
    }
    // Settled by the main session: done for the thread's journal, never a worker turn.
    this.#events.attempt(label, event.id);
    this.#events.done(label, event.id);
    this.#threadOf.delete(event.id);
    this.#settle();
    // A one-shot question (/rqq) is over once answered; no worker turn will run to call exit, so the main session's answer ends it.
    if (payloadOf(event)["oneShot"] === true) {
      try {
        this.closeThread(threadId);
      } catch (error) {
        this.#log(`closing one-shot thread ${threadId} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /** The worker turn's status as the main session reads it. */
  #statusLine(threadId: string): string {
    const activity = this.#activity.get(threadId);
    const now = Date.now();
    const clock = `현재 시각: ${chatClock(now)}`;
    if (!activity) return `${clock}\n워커 턴이 막 끝났거나 시작 전이다.`;
    const secs = (from: number) => `${Math.round((now - from) / 1000)}초`;
    const parts = [clock, `워커 턴 진행${secs(activity.startedAt)}째`, `처리 중인 요청: ${activity.request}`];
    parts.push(activity.tool ? `지금 실행 중인 도구: ${activity.tool.name} (${secs(activity.tool.since)}째)` : "지금 모델이 생각하는 중(도구 실행 없음)");
    if (activity.progress) parts.push(`마지막 진행 표시:\n${activity.progress}`);
    return parts.join("\n");
  }

  #recentLines(threadId: string, n: number): string {
    try {
      return (this.#transcript?.search?.({ threadId, limit: n + 6 }) ?? [])
        .filter((e) => e.text.trim() !== "" && e.type !== "pin")
        .slice(0, n)
        .reverse()
        .map((e) => `${e.direction === "in" ? "←" : "→"} ${chatClock(e.at)} [${e.type}] ${clip(e.text, 300)}`)
        .join("\n");
    } catch {
      return "";
    }
  }

  /**
   * The thread's events go through its inbox: the first starts a turn at once, those arriving while the turn runs wait and
   * the next turn takes them all as one event. Turns of different threads (and routing) run concurrently.
   */
  #enqueueForThread(threadId: string, label: string, event: Event, attempt: number): void {
    const existing = this.#inboxes.get(threadId);
    if (existing) {
      existing.items.push({ event, attempt });
      return;
    }
    const box = { items: [{ event, attempt }] };
    this.#inboxes.set(threadId, box);
    const drain = this.#drain(threadId, label, box).finally(() => this.#drains.delete(drain));
    this.#drains.add(drain);
  }

  async #drain(threadId: string, label: string, box: { items: { event: Event; attempt: number }[] }): Promise<void> {
    let ended = false;
    try {
      // Debounced read: a user message starting a turn waits CHAT_SETTLE_MS for the next one (people send a thought in several
      // messages), longer while more keep coming, up to CHAT_SETTLE_MAX_MS; they all become one turn instead of a turn and a steer.
      const head = box.items[0];
      const CHAT_SETTLE_MS = this.#chatSettleMs;
      if (CHAT_SETTLE_MS > 0 && head !== undefined && head.attempt === 0 && FRONT_EVENTS.includes(head.event.type)) {
        this.#settling.add(threadId);
        try {
          const started = Date.now();
          let seen = 0;
          while (box.items.length > seen && Date.now() - started < CHAT_SETTLE_MAX_MS) {
            seen = box.items.length;
            await new Promise((resolve) => setTimeout(resolve, CHAT_SETTLE_MS));
          }
        } finally {
          this.#settling.delete(threadId);
        }
      }
      // Draining: what waits here stays journaled for the next process instead of starting another turn.
      while (box.items.length > 0 && !this.#draining) {
        const items = box.items.splice(0);
        let suspended = false;
        const first = items[0]?.event;
        // Events steered into the running turn (taken from the inbox mid-turn): they end with it.
        const steered: { event: Event; attempt: number }[] = [];
        this.#activity.set(threadId, { startedAt: Date.now(), request: items.map((i) => describeEvent(i.event)).join(" / ") });
        try {
          const outcome = await this.#turn(threadId, label, items, box, steered);
          if (outcome === "ended") ended = true;
          suspended = outcome === "suspended";
        } catch (error) {
          this.#log(`event ${first?.id} (${first?.type}) failed: ${error instanceof Error ? error.stack : String(error)}`);
          try {
            const notice = this.#onTurnFailed?.({ threadId, request: items.map((i) => describeEvent(i.event)).join(" / "), error, userMessage: [...items, ...steered].some((i) => FRONT_EVENTS.includes(i.event.type)) });
            if (typeof notice === "string" && notice !== "" && first !== undefined) {
              const id = `${first.id}.failed`;
              const out = this.#enter(this.#threadHandler?.name ?? ORCHESTRATOR, { type: "message", threadId, target: this.threads.origin(threadId) ?? { interface: ORCHESTRATOR }, payload: { text: notice } }, id);
              this.threads.recordEvent(threadId, id, "out", this.#events.locate(id));
              this.#transcribe(threadId, "out", out);
            }
          } catch (hookError) {
            this.#log(`onTurnFailed for ${threadId} failed: ${hookError instanceof Error ? hookError.message : String(hookError)}`);
          }
        } finally {
          // Ownership ends with the turn: whatever the thread still holds (typing, a draft, ...) is returned.
          this.resources.releaseAll(threadId);
          this.#activity.delete(threadId);
          this.#interrupts.delete(threadId);
          if (!suspended) for (const item of steered) this.#events.done(label, item.event.id);
          for (const item of [...items, ...steered]) this.#threadOf.delete(item.event.id);
          for (let i = 0; i < items.length + steered.length; i++) this.#settle();
        }
      }
    } finally {
      this.#inboxes.delete(threadId);
    }
    if (this.#closing.delete(threadId)) ended = true;
    if (ended) {
      try {
        this.archive(label);
      } catch (error) {
        this.#log(`archive ${label} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /** One turn: a single event as it is, several as one "batch" event (id of the first, payload { events }). Returns how it ended: the agent ended the thread, or a drain suspended the turn (its events stay unfinished). */
  async #turn(threadId: string, label: string, items: { event: Event; attempt: number }[], box: { items: { event: Event; attempt: number }[] }, steered: { event: Event; attempt: number }[]): Promise<"ended" | "suspended" | undefined> {
    const handler = this.#threadHandler;
    const first = items[0]?.event;
    if (!handler || !first) return undefined;
    const event: Event = items.length === 1 ? first : { id: first.id, type: "batch", source: PIPELINE, payload: { events: items.map((i) => i.event) }, threadId, createdAt: first.createdAt };
    const origin = this.threads.origin(threadId) ?? { interface: ORCHESTRATOR };
    let endThread = false;
    let suspended = false;
    const thread: ThreadHandle = {
      origin,
      agent: () => this.threads.agent(threadId) ?? this.#agents?.default ?? FALLBACK_AGENT,
      session: () => this.threads.session(threadId),
      recordSession: (session) => this.threads.recordSession(threadId, session),
      recordUi: (message, afterEventId) => this.threads.recordUi(threadId, message, afterEventId),
      ui: () => this.threads.ui(threadId),
      reassignAgent: (need, brief) => this.reassignAgent(threadId, need, brief),
    };
    await this.#journaled(label, event, Math.max(...items.map((i) => i.attempt)), (emit) => {
      const ctx: ThreadContext = {
        emit,
        emitDelivered: (input) => {
          const id = emit(input);
          // A re-emitted child (redelivery after a crash) went out in the earlier run.
          if (id === undefined) return Promise.resolve(undefined);
          return new Promise<DeliveryReceipt | undefined>((resolve, reject) => this.#outcomes.set(id, { resolve, reject }));
        },
        attempt: Math.max(...items.map((i) => i.attempt)),
        thread,
        composing: (state) => this.#composing(origin, threadId, state),
        resource: (kind) => this.#resourceHandle(origin, threadId, kind),
        endThread: () => { endThread = true; },
        suspended: () => { suspended = true; },
        // Steering: events waiting in the inbox that accept() takes join the running turn instead of waiting for the next one.
        takeSteers: (accept) => {
          const taken: Event[] = [];
          if (this.#draining) return taken; // the turn is about to be suspended: they reach the next process fresh
          for (let i = 0; i < box.items.length; ) {
            const item = box.items[i];
            if (item === undefined || !accept(item.event)) { i++; continue; }
            box.items.splice(i, 1);
            this.#events.attempt(label, item.event.id);
            steered.push(item);
            taken.push(item.event);
          }
          const activity = this.#activity.get(threadId);
          if (activity && taken.length > 0) activity.request = `${activity.request} / ${taken.map(describeEvent).join(" / ")}`;
          return taken;
        },
        activity: (update) => {
          const activity = this.#activity.get(threadId);
          if (!activity) return;
          if (update.tool === null) delete activity.tool;
          else if (update.tool !== undefined) activity.tool = { name: update.tool.replace(/^mcp__.+?__/, ""), since: Date.now() };
          if (update.progress === "") delete activity.progress;
          else if (update.progress !== undefined) activity.progress = update.progress.slice(0, 400);
        },
        interruptible: (interrupt) => {
          if (interrupt) this.#interrupts.set(threadId, interrupt);
          else this.#interrupts.delete(threadId);
        },
      };
      return handler.receive(event, ctx);
    }, items.map((i) => i.event.id), () => suspended);
    return suspended ? "suspended" : endThread ? "ended" : undefined;
  }

  /**
   * ids: every event this delivery covers (a merged turn covers several), each getting its attempt and done record.
   * unfinished: asked once the body ends; true withholds the done record, so the next process redelivers the events.
   */
  async #journaled(destination: string, event: Event, attempt: number, body: (emit: (input: EventInput) => string | undefined) => void | Promise<void>, ids: string[] = [event.id], unfinished?: () => boolean): Promise<void> {
    // Child ids are positional, so a redelivered receive that repeats the earlier run re-emits the same ids, which this
    // destination's journal recognises. An agent turn is not a replay, though: the redelivered turn checks what the cut-off
    // attempt already did and acts in its own order, so a slot already used holds a repeat only when it carries the same
    // event; a different one is new work and takes the next free slot instead of being dropped as a repeat.
    let emitted = 0;
    const emit = (input: EventInput): string | undefined => {
      let id = `${event.id}.${emitted++}`;
      while (this.deliveries.hasEmitted(destination, event.id, id)) {
        if (this.#sameChild(id, input)) {
          this.#log(`dropping re-emitted event ${id} (already emitted)`);
          return undefined;
        }
        id = `${event.id}.${emitted++}`;
      }
      // Event record first: a crash between the two writes must not lose the child (startup treats it as emitted).
      const child = this.#enter(this.#sourceName(destination), input, id);
      this.deliveries.recordEmitted(destination, event.id, id);
      if (event.threadId !== undefined) {
        this.threads.recordEvent(event.threadId, id, "out", this.#events.locate(id));
        this.#transcribe(event.threadId, "out", child);
      }
      return id;
    };
    for (const id of ids) this.#events.attempt(destination, id);
    try {
      await body(emit);
    } finally {
      // A throwing receive is not retried: it counts as done and the error reaches the loop's log.
      if (unfinished?.() !== true) for (const id of ids) this.#events.done(destination, id);
    }
  }

  /** Whether the child already journaled under id is the event input would emit (same type, payload and target). */
  #sameChild(id: string, input: EventInput): boolean {
    const at = this.#events.locate(id);
    const prior = at === undefined ? undefined : this.#events.read(at, id);
    if (prior === undefined) return true; // body unreadable: keep the old behaviour and treat the slot as the repeat
    const key = (e: { type: string; payload?: unknown; target?: unknown }) => JSON.stringify([e.type, e.payload ?? null, e.target ?? null]);
    return key(prior) === key(input);
  }

  /** Name an emitted event carries as its source: the thread handler's, since only it emits. */
  #sourceName(destination: string): string {
    return destination.startsWith("thread:") && this.#threadHandler ? this.#threadHandler.name : destination;
  }

  /**
   * Moves a finished destination's journals (deliveries/<destination>.jsonl and, for a thread, threads/<id>.jsonl)
   * under archive/. Only a thread's exit calls this: when an interface ends is undecided.
   */
  archive(destination: string): void {
    const isThread = destination.startsWith("thread:");
    if (!isThread && !destination.startsWith("interface:") && !destination.startsWith("sink:")) {
      throw new Error(`cannot archive "${destination}": not an interface:, sink: or thread: destination`);
    }
    const open = this.#events.open(destination);
    if (open.length > 0) {
      throw new Error(`cannot archive ${destination}: ${open.length} event(s) not done (${open.join(", ")})`);
    }
    this.deliveries.archive(destination);
    if (isThread) {
      const threadId = destination.slice("thread:".length);
      this.threads.archive(threadId, join(this.#dataDir, "archive", "threads"));
      this.#onArchive?.(threadId);
    }
  }
}
