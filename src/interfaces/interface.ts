import type { Event, EventInput } from "../orchestrator/event.ts";
import type { ResourceSpec } from "../orchestrator/resources.ts";

export type ComposingState = "start" | "stop";

export type InterfaceContext = {
  /** 1 on first delivery of the event, +1 per redelivery after a crash; with event.id it lets an interface skip side effects already done. */
  readonly attempt: number;
  /** Where inside the interface this delivery goes (event.target.address, or defaultAddress when the Orchestrator chose this interface). */
  readonly address?: unknown;
};

/** What a delivery produced on the interface: the ids of the messages it created (Telegram message_id; several for a split text). */
/** where: a short note on where the message landed (e.g. "topic 123", "main chat: no topic mode"), shown to the sending agent. */
export type DeliveryReceipt = { messageIds?: number[]; where?: string };

/** An endpoint that reaches a human. What it sends in becomes events (submit); what a thread raises comes out of deliver(). */
export type Interface = {
  readonly name: string;
  /** Shown to the router when the Orchestrator interface picks where a message goes. */
  readonly describe: string;
  /** Address used when the Orchestrator interface chooses this interface for a message that has none. */
  readonly defaultAddress?: unknown;
  /**
   * Only answers where it was spoken to (the company Slack): a message there never makes it the user's place for unaddressed
   * messages, which it could not deliver (no address) and should not carry (personal threads speaking into a work chat).
   */
  readonly addressedOnly?: true;
  /** The address of the conversation this event starts; becomes the thread's origin. Undefined when the interface has no addresses. */
  addressOf?(event: Event): unknown;
  /** Durable: called once per message event; the orchestrator's per-destination journal dedups redeliveries. */
  deliver(event: Event, ctx: InterfaceContext): void | DeliveryReceipt | Promise<void | DeliveryReceipt>;
  /**
   * Ephemeral signal that the thread is writing a message to address; never journaled or retried. Legacy: an interface that
   * declares resources.typing is driven through it instead, so several threads at one address do not switch each other off.
   */
  composing?(state: ComposingState, address: unknown): void;
  /**
   * What this interface has one of per address and threads share through the orchestrator (src/orchestrator/resources.ts).
   * Known kinds: typing (shared; on while a thread composes) and draft (mux; state { text }, the progress tool).
   */
  readonly resources?: Readonly<Record<string, ResourceSpec>>;
};

export type Submit = (source: string, input: EventInput) => unknown;

export function isInterface(value: unknown): value is Interface {
  if (typeof value !== "object" || value === null) return false;
  const optionalFunction = (key: string) => !(key in value) || (value as Record<string, unknown>)[key] === undefined || typeof (value as Record<string, unknown>)[key] === "function";
  return (
    "name" in value && typeof value.name === "string" && value.name !== "" &&
    "describe" in value && typeof value.describe === "string" &&
    "deliver" in value && typeof value.deliver === "function" &&
    optionalFunction("composing") && optionalFunction("addressOf") &&
    (!("resources" in value) || value.resources === undefined || (typeof value.resources === "object" && value.resources !== null))
  );
}
