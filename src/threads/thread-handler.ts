import type { ComposingState, DeliveryReceipt } from "../interfaces/interface.ts";
import type { Event, EventInput, InterfaceRef } from "../orchestrator/event.ts";
import type { ResourceHandle } from "../orchestrator/resources.ts";
import type { ThreadSession } from "../orchestrator/threads.ts";

/** The thread the current event was routed to; a handler never sees other threads. */
export type ThreadHandle = {
  /** The interface that started the thread (or Orchestrator); fixed for the thread's life. */
  readonly origin: InterfaceRef;
  /** The agent definition id the thread runs with now (absent in handles that predate agents). */
  agent?(): string;
  session(): ThreadSession | undefined;
  recordSession(session: ThreadSession): void;
  /** Persists an A2UI message shown in this thread, placed after the event with afterEventId. */
  recordUi(message: unknown, afterEventId?: string): void;
  /** Every A2UI message kept so far, the user's own input among them. */
  ui?(): readonly { afterEventId?: string; message: unknown }[];
  /** At a handoff that asks for another kind of agent: the router picks the next session's agent from need and brief. */
  reassignAgent?(need: string, brief: string): Promise<string>;
};

export type ThreadContext = {
  /** What a handler emits becomes a new event entering the orchestrator. */
  emit(input: EventInput): void;
  /**
   * Emits like emit and resolves once the orchestrator has dispatched the event: for an interface, after its deliver() returned;
   * rejects with the deliver error (e.g. Telegram refused it), so a send tool can hand the failure back to the agent.
   */
  emitDelivered?(input: EventInput): Promise<DeliveryReceipt | undefined>;
  /** 1 on first delivery of the event, +1 per redelivery after a crash. */
  readonly attempt: number;
  readonly thread: ThreadHandle;
  /** Tells the origin interface that a message is being written (or no longer); ignored when the origin has no way to show it. */
  composing(state: ComposingState): void;
  /**
   * This thread's handle on a resource of its origin interface at its origin address (e.g. "draft"), held through the
   * orchestrator's ledger; undefined when the origin declares no such resource. Whatever is still held returns when the turn ends.
   */
  resource?(kind: string): ResourceHandle | undefined;
  /** Steering: takes the events that arrived for this thread while the turn runs and that accept() approves; they are part of this turn and do not start another. */
  takeSteers?(accept: (event: Event) => boolean): Event[];
  /** What the running turn is doing right now (the tool in flight, null when none; the latest progress text), for the main session's status answers. */
  activity?(update: { tool?: string | null; progress?: string }): void;
  /** The running turn registers how to cut it short (undefined when it ends), so the main session can stop it on the user's word. */
  interruptible?(interrupt: (() => void) | undefined): void;
  /** Archives this event's thread once this receive() returns and its done record is written. */
  endThread(): void;
  /** The turn stopped at a suspension point for a restart: its events stay unfinished, and the next process redelivers them. */
  suspended?(): void;
};

/** Runs the threads: every event routed to a thread arrives here with its threadId. */
export type ThreadHandler = {
  readonly name: string;
  receive(event: Event, ctx: ThreadContext): void | Promise<void>;
  /**
   * A side question (btw) asked while the thread's turn runs: a fork of the running session answers it with read tools and the
   * turn goes on undisturbed. Resolves to the answer text; undefined when no fork can run (no live session, another backend) or
   * the fork judged the message to be work, not a question: the caller then hands the message to the turn as usual.
   */
  aside?(threadId: string, question: string): Promise<string | undefined>;
};
