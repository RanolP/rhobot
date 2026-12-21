import type { Interface } from "../interfaces/interface.ts";
import type { InterfaceRef } from "./event.ts";
import type { Criteria } from "../router/router.ts";
import type { Sink } from "./sinks.ts";
import type { Thread } from "./threads.ts";

export const NEW_THREAD = "새 스레드";
export const THREAD_PREFIX = "thread:";

export type Destination =
  | { kind: "interface"; iface: Interface; address?: unknown }
  | { kind: "sink"; sink: Sink }
  | { kind: "thread"; threadId: string }
  /** origin: given by a pipeline route; otherwise the event's own source decides it. */
  | { kind: "new-thread"; origin?: InterfaceRef };

export type Destinations = {
  /** Option label to destination. */
  readonly byLabel: ReadonlyMap<string, Destination>;
  /** Option label to description: the router's choice criteria. */
  readonly criteria: Criteria;
};

/** Events that always carry work (record, unsubscribe, archive) even when nothing is worth telling: never offered the Null sink. */
const MUST_HANDLE = new Set(["mail.received"]);

/** Whether the router may drop this event to the Null sink (a batch may not when any event inside must be handled). */
export function droppable(event: { type: string; payload?: unknown }): boolean {
  if (MUST_HANDLE.has(event.type)) return false;
  if (event.type !== "batch") return true;
  const inner = (event.payload as { events?: unknown } | undefined)?.events;
  return !(Array.isArray(inner) && inner.some((e) => MUST_HANDLE.has((e as { type?: string } | null)?.type ?? "")));
}

/**
 * Without `interfaces`: the choices for an incoming event (open threads, a new thread, the sinks).
 * With `interfaces`: the choices of the Orchestrator interface for a message (those interfaces, open threads, the sinks; no new thread).
 */
export function buildDestinations(input: {
  sinks: readonly Sink[];
  threads: readonly Thread[];
  interfaces?: readonly Interface[];
  /** Extra context per thread (last activity, busy, recent lines) appended to its description; undefined adds nothing. */
  describeThread?: (thread: Thread) => string | undefined;
}): Destinations {
  const byLabel = new Map<string, Destination>();
  const criteria: Record<string, string | null> = {};
  const add = (label: string, destination: Destination, describe: string) => {
    byLabel.set(label, destination);
    criteria[label] = describe;
  };
  for (const iface of input.interfaces ?? []) {
    if (iface.addressedOnly === true) continue; // reached only by replying where it was spoken to, never picked
    add(iface.name, { kind: "interface", iface, ...(iface.defaultAddress === undefined ? {} : { address: iface.defaultAddress }) }, iface.describe);
  }
  for (const thread of input.threads) {
    const from = `${thread.origin.interface}${thread.origin.address === undefined ? "" : ` ${JSON.stringify(thread.origin.address)}`}`;
    const extra = input.describeThread?.(thread);
    add(THREAD_PREFIX + thread.id, { kind: "thread", threadId: thread.id }, `열려 있는 스레드 ${thread.id} (${thread.createdAt} 시작, 시작한 인터페이스 ${from})${extra ? `\n${extra}` : ""}`);
  }
  if (input.interfaces === undefined) add(NEW_THREAD, { kind: "new-thread" }, "새 스레드를 열어 이 이벤트를 첫 메시지로 보낸다");
  for (const sink of input.sinks) add(sink.name, { kind: "sink", sink }, sink.describe);
  return { byLabel, criteria };
}
