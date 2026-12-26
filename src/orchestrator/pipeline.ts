import type { Event, InterfaceRef } from "./event.ts";

/**
 * A fixed destination a rule gives instead of the router's pick: an open thread (the router decides when it is gone), a new
 * thread with that origin, or a notice: a new thread with that origin gets text as a rhobot message and no agent turn runs.
 */
export type Route = { thread: string } | { newThread: InterfaceRef } | { notice: string; origin: InterfaceRef };

/**
 * What a rule says about one event: discard it, let it through, hold it in the buffer of key until quietMs without news or
 * maxWaitMs since the first, or send it to a fixed route without asking the router.
 */
export type Verdict = "drop" | "pass" | { key: string; quietMs: number; maxWaitMs: number } | { route: Route };

const isRef = (value: unknown): value is InterfaceRef => typeof value === "object" && value !== null && typeof (value as Record<string, unknown>)["interface"] === "string";

export function isRoute(value: unknown): value is Route {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  if ("thread" in v) return typeof v["thread"] === "string" && v["thread"] !== "";
  if ("newThread" in v) return isRef(v["newThread"]);
  if ("notice" in v) return typeof v["notice"] === "string" && v["notice"] !== "" && isRef(v["origin"]);
  return false;
}

/**
 * A pipeline rule, loaded from a plugin file (default export). It sees one event and must answer synchronously.
 * priority (a finite number, default 0) orders the rules: higher runs first; equal priorities keep the given order (built-ins, then plugin file names).
 */
export type Rule = { readonly name: string; readonly priority?: number; evaluate(event: Event): Verdict };

export function isRule(value: unknown): value is Rule {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  if (typeof v["name"] !== "string" || v["name"] === "" || typeof v["evaluate"] !== "function") return false;
  return v["priority"] === undefined || (typeof v["priority"] === "number" && Number.isFinite(v["priority"]));
}

const priorityOf = (rule: Rule): number => (typeof rule.priority === "number" && Number.isFinite(rule.priority) ? rule.priority : 0);

/** The rules in evaluation order: higher priority first, the given order among equals (Array.prototype.sort is stable). */
export function orderRules(rules: readonly Rule[]): Rule[] {
  return [...rules].sort((a, b) => priorityOf(b) - priorityOf(a));
}

function isDebounce(verdict: unknown): verdict is { key: string; quietMs: number; maxWaitMs: number } {
  if (typeof verdict !== "object" || verdict === null) return false;
  const v = verdict as Record<string, unknown>;
  return typeof v["key"] === "string" && typeof v["quietMs"] === "number" && v["quietMs"] >= 0 && typeof v["maxWaitMs"] === "number" && v["maxWaitMs"] >= 0;
}

type Buffer = { events: Event[]; quiet: ReturnType<typeof setTimeout> | undefined; max: ReturnType<typeof setTimeout> };

/**
 * Rules run in priority order (see orderRules) and the first verdict other than "pass" wins; no rule means pass. Debounced events wait in a buffer per key,
 * which holds only memory: the orchestrator journals every event first and rebuilds the buffer from the journal after a restart.
 */
export class Pipeline {
  readonly #rules: () => readonly Rule[];
  readonly #release: (key: string, events: Event[]) => void;
  readonly #log: (message: string) => void;
  readonly #buffers = new Map<string, Buffer>();

  constructor(options: { rules: () => readonly Rule[]; release: (key: string, events: Event[]) => void; log: (message: string) => void }) {
    this.#rules = options.rules;
    this.#release = options.release;
    this.#log = options.log;
  }

  /** "held": the pipeline keeps the event and releases it later through release(). */
  accept(event: Event): "drop" | "pass" | "held" | { route: Route } {
    for (const rule of orderRules(this.#rules())) {
      let verdict: unknown;
      try {
        verdict = rule.evaluate(event);
      } catch (error) {
        this.#log(`rule ${rule.name} failed on event ${event.id}: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      if (verdict === "pass") continue;
      if (verdict === "drop") return "drop";
      if (isDebounce(verdict)) {
        this.#hold(verdict, event);
        return "held";
      }
      if (typeof verdict === "object" && verdict !== null && "route" in verdict && isRoute(verdict.route)) return { route: verdict.route };
      this.#log(`rule ${rule.name} returned an invalid verdict for event ${event.id}, treated as pass`);
    }
    return "pass";
  }

  #hold(verdict: { key: string; quietMs: number; maxWaitMs: number }, event: Event): void {
    const { key, quietMs, maxWaitMs } = verdict;
    let buffer = this.#buffers.get(key);
    if (!buffer) {
      // Measured from the event, not from now: a buffer rebuilt after a restart must not start its wait over, or frequent deploys postpone it forever.
      // An overdue one still waits a second, so the rest of the replayed events join it.
      const age = Date.now() - Date.parse(event.createdAt);
      const left = age > 0 ? Math.max(maxWaitMs - age, Math.min(maxWaitMs, 1000)) : maxWaitMs;
      buffer = { events: [], quiet: undefined, max: setTimeout(() => this.#flush(key), left) };
      this.#buffers.set(key, buffer);
    }
    buffer.events.push(event);
    clearTimeout(buffer.quiet);
    buffer.quiet = setTimeout(() => this.#flush(key), quietMs);
  }

  #flush(key: string): void {
    const buffer = this.#buffers.get(key);
    if (!buffer) return;
    clearTimeout(buffer.quiet);
    clearTimeout(buffer.max);
    this.#buffers.delete(key);
    this.#release(key, buffer.events);
  }

  /** Drops the timers; what is still buffered stays in the journal for the next start. */
  stop(): void {
    for (const buffer of this.#buffers.values()) {
      clearTimeout(buffer.quiet);
      clearTimeout(buffer.max);
    }
    this.#buffers.clear();
  }
}
