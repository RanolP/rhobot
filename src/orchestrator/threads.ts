import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { JsonlFile, moveInto, type EventLocator } from "../durable/journal.ts";
import type { Event, InterfaceRef } from "./event.ts";
import { DEFAULT_AGENT } from "../agents/agent-facts.ts";
import type { AgentSnapshot } from "../agents/agents.ts";

/**
 * origin: the interface that started the thread (Orchestrator when no interface did); set once, never changes.
 * agent: the agent definition the thread runs with, never empty; auto when the router picked it. A change applies at a
 * session boundary only (the thread handler forces a handoff first).
 */
export type Thread = { readonly id: string; readonly createdAt: string; readonly origin: InterfaceRef; readonly agent: string; readonly auto?: true; readonly cause?: ThreadCause };

/**
 * How a thread came to be: the event that opened it (its id, type and source) and, when another thread's work led to it
 * (an event that thread emitted, or one naming it after it closed), that thread as parent. Recorded once at open.
 */
/** channel: opened by a thread.split marked as a standing topic channel (the panel lists it under 채널). */
export type ThreadCause = { readonly eventId: string; readonly type: string; readonly source: string; readonly parent?: string; readonly channel?: true };

export const ORCHESTRATOR = "Orchestrator";

/** The panel's custom views a topic channel can declare as its own (each was once a page of its own). */
export const CHANNEL_WIDGETS = ["scrum", "todo", "bookmarks", "news", "storybook", "cards", "notes", "followers", "projects"] as const;

/** The agent of a thread opened without one, and of threads journaled before agents existed. */
export const FALLBACK_AGENT = DEFAULT_AGENT;

/**
 * The backend session currently serving a thread; handoff is the document a new session was started from.
 * Without sessionId the record is a pending handoff: the next event starts a new session from that document.
 * agent: the settings the session started with; absent on sessions recorded before agents existed.
 */
export type ThreadSession = {
  readonly backend: string;
  readonly sessionId?: string;
  readonly handoff?: string;
  readonly agent?: AgentSnapshot;
  /** On a handoff record: why the session rolled over (idle: it retired itself while quiet; agent: the agent called handoff; settings: the thread's agent settings changed), when, and the session it ended. */
  readonly reason?: HandoffReason;
  readonly at?: string;
  readonly from?: string;
};

export type HandoffReason = "idle" | "agent" | "settings";

/** A thread's session rollovers so far: how many, and the latest one. */
export type Rollovers = { count: number; last?: { at: string; reason: HandoffReason } };

export type AgentChoice = { agent: string; auto?: boolean };

type ThreadRecord =
  | { kind: "opened"; createdAt: string; origin: InterfaceRef; agent?: string; auto?: true; cause?: ThreadCause }
  | { kind: "agent"; agent: string; auto?: true }
  | { kind: "channel" }
  | { kind: "widget"; widget: string | null }
  | { kind: "event"; eventId: string; direction: "in" | "out"; at?: EventLocator; importedFrom?: string }
  | { kind: "session"; backend: string; sessionId?: string; handoff?: string; agent?: AgentSnapshot; reason?: HandoffReason; at?: string; from?: string }
  | { kind: "ui"; message: unknown; afterEventId?: string };

/** One entry of a thread's history: at, where its body sits in the event journal; importedFrom, the thread it was copied from. */
export type ThreadLogEntry = { direction: "in" | "out"; event: Event; at?: EventLocator; importedFrom?: string };

/**
 * A thread's history with entries copied in from another thread (thread_import) put at their own time among the thread's
 * own, which keep the order they were recorded in: copied entries land below the time they happened, not below the import.
 */
export function placeImported<T extends { event: { createdAt: string }; importedFrom?: string }>(log: T[]): T[] {
  const imported = log.filter((l) => l.importedFrom !== undefined).sort((a, b) => (a.event.createdAt < b.event.createdAt ? -1 : a.event.createdAt > b.event.createdAt ? 1 : 0));
  if (imported.length === 0) return log;
  const out: T[] = [];
  let i = 0;
  for (const own of log) {
    if (own.importedFrom !== undefined) continue;
    while (i < imported.length && imported[i]!.event.createdAt <= own.event.createdAt) out.push(imported[i++]!);
    out.push(own);
  }
  while (i < imported.length) out.push(imported[i++]!);
  return out;
}

/** An A2UI message the agent showed, with the event it followed in the conversation. */
export type UiRecord = { afterEventId?: string; message: unknown };

/** firstIn: the first event delivered to the thread, for threads opened before causes were recorded. */
/** widget: the panel screen this topic channel declared as its own (a window that is out on its canvas from the start). */
type Entry = { thread: Thread; file: JsonlFile; seen: Set<string>; session?: ThreadSession; ui: UiRecord[]; rollovers: Rollovers; firstIn?: string; widget?: string };

/** A session record counts as a rollover when it carries a reason and is a pending handoff (no sessionId yet). */
const rolloverOf = (record: { sessionId?: unknown; handoff?: unknown; reason?: unknown; at?: unknown }): { at: string; reason: HandoffReason } | undefined =>
  record.sessionId === undefined && typeof record.handoff === "string" && (record.reason === "idle" || record.reason === "agent" || record.reason === "settings") && typeof record.at === "string" ? { at: record.at, reason: record.reason } : undefined;

/** The agent fields of a thread record, folded the same way on open and on load. */
const agentOf = (agent: string, auto: boolean | undefined) => ({ agent, ...(auto === true ? { auto: true as const } : {}) });

/** One append-only <dir>/<threadId>.jsonl per thread; every file is loaded at construction so threads survive a restart. */
export class ThreadRegistry {
  #threads = new Map<string, Entry>();
  readonly #dir: string;
  readonly #fallbackAgent: string;

  constructor(dir: string, warn: (message: string) => void = (message) => console.error(message), fallbackAgent: string = FALLBACK_AGENT) {
    this.#dir = dir;
    this.#fallbackAgent = fallbackAgent;
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir).filter((n) => n.endsWith(".jsonl")).sort()) this.#load(name.slice(0, -".jsonl".length), warn);
  }

  /** Reads <dir>/<id>.jsonl into the registry; false when it has no "opened" record. */
  #load(id: string, warn: (message: string) => void): boolean {
    const fallbackAgent = this.#fallbackAgent;
    {
      const file = new JsonlFile(join(this.#dir, `${id}.jsonl`));
      let createdAt: string | undefined;
      let origin: InterfaceRef = { interface: ORCHESTRATOR };
      let agent = { agent: fallbackAgent } as { agent: string; auto?: true };
      let cause: ThreadCause | undefined;
      const entry: Entry = { thread: { id, createdAt: "", origin, agent: fallbackAgent }, file, seen: new Set(), ui: [], rollovers: { count: 0 } };
      for (const record of file.read(warn) as Partial<ThreadRecord>[]) {
        if (record.kind === "opened") {
          createdAt = record.createdAt;
          if (record.origin !== undefined) origin = record.origin;
          if (record.cause !== undefined && typeof record.cause.eventId === "string") cause = record.cause;
          if (typeof record.agent === "string" && record.agent !== "") agent = agentOf(record.agent, record.auto);
        }
        else if (record.kind === "agent" && typeof record.agent === "string" && record.agent !== "") agent = agentOf(record.agent, record.auto);
        else if (record.kind === "channel" && cause !== undefined) cause = { ...cause, channel: true };
        else if (record.kind === "widget") {
          if (typeof record.widget === "string" && record.widget !== "") entry.widget = record.widget;
          else delete entry.widget;
        }
        else if (record.kind === "event") {
          entry.seen.add(`${record.direction}:${record.eventId}`);
          if (record.direction === "in" && record.importedFrom === undefined && entry.firstIn === undefined && typeof record.eventId === "string") entry.firstIn = record.eventId;
        }
        else if (record.kind === "ui" && record.message !== undefined) {
          entry.ui.push({ ...(record.afterEventId === undefined ? {} : { afterEventId: record.afterEventId }), message: record.message });
        }
        else if (record.kind === "session" && record.backend !== undefined) {
          entry.session = {
            backend: record.backend,
            ...(record.sessionId === undefined ? {} : { sessionId: record.sessionId }),
            ...(record.handoff === undefined ? {} : { handoff: record.handoff }),
            ...(record.agent === undefined ? {} : { agent: record.agent }),
            ...(record.reason === undefined ? {} : { reason: record.reason }),
            ...(record.at === undefined ? {} : { at: record.at }),
            ...(record.from === undefined ? {} : { from: record.from }),
          };
          const rollover = rolloverOf(record);
          if (rollover) entry.rollovers = { count: entry.rollovers.count + 1, last: rollover };
        }
      }
      if (createdAt === undefined) {
        warn(`${file.path}: no "opened" record, thread skipped`);
        return false;
      }
      entry.thread = { id, createdAt, origin, ...agent, ...(cause === undefined ? {} : { cause }) };
      this.#threads.set(id, entry);
      return true;
    }
  }

  /**
   * Brings an archived thread back (the user wrote into it after it ended): its file moves from archiveDir back into the
   * registry with its history and latest session, so the next event resumes that session. False when there is none to revive.
   */
  revive(id: string, archiveDir: string, warn: (message: string) => void = (message) => console.error(message)): boolean {
    if (this.#threads.has(id)) return true;
    if (!/^[A-Za-z0-9_-]+$/.test(id)) return false;
    const archived = join(archiveDir, `${id}.jsonl`);
    if (!existsSync(archived)) return false;
    moveInto(archived, this.#dir);
    return this.#load(id, warn);
  }

  open(origin: InterfaceRef, choice?: AgentChoice, cause?: ThreadCause): Thread {
    const agent = agentOf(choice?.agent || this.#fallbackAgent, choice?.agent ? choice.auto : undefined);
    const thread: Thread = { id: randomUUID().slice(0, 8), createdAt: new Date().toISOString(), origin, ...agent, ...(cause === undefined ? {} : { cause }) };
    mkdirSync(this.#dir, { recursive: true });
    const file = new JsonlFile(join(this.#dir, `${thread.id}.jsonl`));
    file.append({ kind: "opened", createdAt: thread.createdAt, origin, ...agent, ...(cause === undefined ? {} : { cause }) } satisfies ThreadRecord);
    this.#threads.set(thread.id, { thread, file, seen: new Set(), ui: [], rollovers: { count: 0 } });
    return thread;
  }

  /** The thread's agent definition id; undefined for an unknown thread. */
  agent(id: string): string | undefined {
    return this.#threads.get(id)?.thread.agent;
  }

  /**
   * The thread's agent changes (the router's pick at a handoff, auto): recorded now, applied by the thread handler when the
   * next session starts. A live session still on the old agent hands off first.
   */
  setAgent(id: string, agent: string, auto?: boolean): boolean {
    const entry = this.#threads.get(id);
    if (!entry || agent === "") return false;
    const next = agentOf(agent, auto);
    if (entry.thread.agent === next.agent && entry.thread.auto === next.auto) return true;
    entry.file.append({ kind: "agent", ...next } satisfies ThreadRecord);
    const t = entry.thread;
    entry.thread = { id: t.id, createdAt: t.createdAt, origin: t.origin, ...next, ...(t.cause === undefined ? {} : { cause: t.cause }) };
    return true;
  }

  /** A split-off thread becomes a standing topic channel after it opened (the user agreed later). False when it has no cause to mark. */
  markChannel(id: string): boolean {
    const entry = this.#threads.get(id);
    const cause = entry?.thread.cause;
    if (!entry || cause === undefined) return false;
    if (cause.channel === true) return true;
    entry.file.append({ kind: "channel" } satisfies ThreadRecord);
    entry.thread = { ...entry.thread, cause: { ...cause, channel: true } };
    return true;
  }

  /**
   * A thread declares the custom view (widget) of its topic channel, or drops it with null. A thread with a widget is a
   * standing channel whether or not it was split off; the panel has the widget's window out on its canvas.
   */
  setWidget(id: string, widget: string | null): boolean {
    const entry = this.#threads.get(id);
    if (!entry) return false;
    if ((entry.widget ?? null) === widget) return true;
    entry.file.append({ kind: "widget", widget } satisfies ThreadRecord);
    if (widget === null) delete entry.widget;
    else entry.widget = widget;
    return true;
  }

  widget(id: string): string | undefined {
    return this.#threads.get(id)?.widget;
  }

  /** The first event delivered to the thread; the fallback for threads opened before causes were recorded. */
  firstIn(id: string): string | undefined {
    return this.#threads.get(id)?.firstIn;
  }

  /** Moves the thread's file to archiveDir and forgets the thread; later events addressed to it find no thread. */
  archive(id: string, archiveDir: string): void {
    const entry = this.#threads.get(id);
    if (!entry) return;
    entry.file.close();
    this.#threads.delete(id);
    moveInto(entry.file.path, archiveDir);
  }

  has(id: string): boolean {
    return this.#threads.has(id);
  }

  origin(id: string): InterfaceRef | undefined {
    return this.#threads.get(id)?.thread.origin;
  }

  /** When the thread's journal was last written (ISO), or undefined if it cannot be read. */
  lastActivity(id: string): string | undefined {
    const entry = this.#threads.get(id);
    if (!entry) return undefined;
    try {
      return statSync(entry.file.path).mtime.toISOString();
    } catch {
      return undefined;
    }
  }

  list(): Thread[] {
    return [...this.#threads.values()].map((entry) => entry.thread);
  }

  /**
   * Event delivered to ("in") or emitted from ("out") the thread; recording the same one twice is a no-op. at: where its body
   * sits in the event journal, so the thread's history reads it directly instead of scanning every week file.
   * importedFrom: the event was copied in later from that thread's history (thread_import); it is shown at its own time and
   * never counts as the thread's first event. Returns whether a record was written.
   */
  recordEvent(threadId: string, eventId: string, direction: "in" | "out", at?: EventLocator, importedFrom?: string): boolean {
    const entry = this.#threads.get(threadId);
    if (!entry || entry.seen.has(`${direction}:${eventId}`)) return false;
    entry.file.append({ kind: "event", eventId, direction, ...(at === undefined ? {} : { at }), ...(importedFrom === undefined ? {} : { importedFrom }) } satisfies ThreadRecord);
    entry.seen.add(`${direction}:${eventId}`);
    if (direction === "in" && importedFrom === undefined) entry.firstIn ??= eventId;
    return true;
  }

  /** Whether the thread's history already holds this event, in either direction (a split's opening event is out in its parent, in in the child). */
  holdsEvent(threadId: string, eventId: string): boolean {
    const seen = this.#threads.get(threadId)?.seen;
    return seen !== undefined && (seen.has(`in:${eventId}`) || seen.has(`out:${eventId}`));
  }

  /** The latest session record wins; pass handoff when the new session was started from a handoff document. */
  recordSession(threadId: string, session: ThreadSession): void {
    const entry = this.#threads.get(threadId);
    if (!entry) throw new Error(`unknown thread ${threadId}`);
    entry.file.append({ kind: "session", ...session } satisfies ThreadRecord);
    entry.session = session;
    const rollover = rolloverOf(session);
    if (rollover) entry.rollovers = { count: entry.rollovers.count + 1, last: rollover };
  }

  /** How often the thread's session rolled over to a new one (handoffs), and the latest; for list_threads and the panel. */
  rollovers(threadId: string): Rollovers | undefined {
    return this.#threads.get(threadId)?.rollovers;
  }

  /** Persists an A2UI message shown in the thread, placed after the event it answered. */
  recordUi(threadId: string, message: unknown, afterEventId?: string): void {
    const entry = this.#threads.get(threadId);
    if (!entry) throw new Error(`unknown thread ${threadId}`);
    entry.file.append({ kind: "ui", message, ...(afterEventId === undefined ? {} : { afterEventId }) } satisfies ThreadRecord);
    entry.ui.push({ ...(afterEventId === undefined ? {} : { afterEventId }), message });
  }

  ui(threadId: string): UiRecord[] {
    return this.#threads.get(threadId)?.ui ?? [];
  }

  session(threadId: string): ThreadSession | undefined {
    return this.#threads.get(threadId)?.session;
  }
}
