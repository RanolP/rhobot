import type { KeptMap } from "../durable/kept.ts";

/**
 * Approved stack layers, held per thread until settleMs pass with no further approval there, so approvals pressed one after
 * another become one deploy. Their requests are already answered, so nothing else would ask again: they are kept on disk
 * until released, and the next process takes up what this one did not get to (resume).
 */
export class HeldApprovals {
  readonly #kept: KeptMap<string[]>;
  readonly #settleMs: number;
  readonly #release: (threadId: string, ids: ReadonlySet<string>) => void;
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(options: { kept: KeptMap<string[]>; settleMs: number; release: (threadId: string, ids: ReadonlySet<string>) => void }) {
    this.#kept = options.kept;
    this.#settleMs = options.settleMs;
    this.#release = options.release;
  }

  hold(threadId: string, id: string): void {
    this.#kept.set(threadId, [...new Set([...(this.#kept.get(threadId) ?? []), id])]);
    this.#arm(threadId);
  }

  /** At start: approvals held by a process that ended before it released them. */
  resume(): string[] {
    const threads = this.#kept.entries().map(([threadId]) => threadId);
    for (const threadId of threads) this.#arm(threadId);
    return threads;
  }

  /** Before a drain or a stop: releases all of them at once. One approved after this is kept for the next process. */
  flush(): void {
    for (const [threadId] of this.#kept.entries()) this.#settle(threadId);
  }

  #arm(threadId: string): void {
    clearTimeout(this.#timers.get(threadId));
    this.#timers.set(threadId, setTimeout(() => this.#settle(threadId), this.#settleMs).unref());
  }

  #settle(threadId: string): void {
    clearTimeout(this.#timers.get(threadId));
    this.#timers.delete(threadId);
    const ids = this.#kept.get(threadId);
    if (ids === undefined) return;
    this.#release(threadId, new Set(ids));
    this.#kept.delete(threadId);
  }
}
