import type { KeptMap } from "../durable/kept.ts";

/** One message people wrote in a channel, waiting to be read with the rest of its talk. */
export type Said = { ts: string; threadTs?: string; user: string; text: string; mention?: true };
/** A talk with unread messages: a Slack thread (root), or a channel's own top-level talk. since: when the first one came, last: the latest. */
export type Talk = { channel: string; root?: string; code?: true; since: number; last: number; said: Said[] };

/** How long a talk must be silent before it is read: one person may still be typing the rest, several are talking to each other. max: read by then anyway. */
export type Quiet = { solo: number; group: number; max: number };
export const QUIET: Quiet = { solo: 20_000, group: 60_000, max: 5 * 60_000 };

export function dueAt(talk: Talk, quiet: Quiet = QUIET): number {
  const people = new Set(talk.said.map((s) => s.user)).size;
  return Math.min(talk.last + (people > 1 ? quiet.group : quiet.solo), talk.since + quiet.max);
}

/** While the bot is still writing in that talk, it is looked at again this often. */
const BUSY_MS = 5_000;

/**
 * Slack is a live chat: people write a thought in several messages and talk over each other. Instead of an answer per
 * message, a talk is read once when it has gone quiet. The unread messages are kept until their answer is handed on, so a
 * restart in between only delays it.
 */
export class QuietTalks<T> {
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #reading = new Set<string>();
  #stopped = false;
  readonly #kept: KeptMap<Talk>;
  readonly #o: { read(talk: Talk): Promise<T | undefined>; answer(read: T): void; busy(talk: Talk): boolean; log(message: string): void; quiet?: Quiet };

  constructor(kept: KeptMap<Talk>, options: { read(talk: Talk): Promise<T | undefined>; answer(read: T): void; busy(talk: Talk): boolean; log(message: string): void; quiet?: Quiet }) {
    this.#kept = kept;
    this.#o = options;
  }

  hear(key: string, where: Pick<Talk, "channel" | "root" | "code">, said: Said): void {
    const now = Date.now();
    const had = this.#kept.get(key);
    this.#kept.set(key, { ...where, since: had?.since ?? now, last: now, said: [...(had?.said ?? []), said] });
    this.#arm(key);
  }

  /** Takes up what the process before a restart had not read yet. */
  sweep(): void {
    for (const [key] of this.#kept.entries()) this.#arm(key);
  }

  stop(): void {
    this.#stopped = true;
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
  }

  #arm(key: string, atLeast = 0): void {
    const talk = this.#kept.get(key);
    if (this.#stopped || talk === undefined || this.#reading.has(key)) return;
    clearTimeout(this.#timers.get(key));
    const timer = setTimeout(() => void this.#due(key), Math.max(atLeast, dueAt(talk, this.#o.quiet) - Date.now()));
    timer.unref?.();
    this.#timers.set(key, timer);
  }

  async #due(key: string): Promise<void> {
    this.#timers.delete(key);
    const talk = this.#kept.get(key);
    if (talk === undefined || this.#stopped) return;
    // Its last answer is still being written: a second one beside it would answer the same talk twice.
    if (this.#o.busy(talk) && Date.now() < talk.since + (this.#o.quiet ?? QUIET).max) return this.#arm(key, BUSY_MS);
    this.#reading.add(key);
    try {
      const read = await this.#o.read(talk).catch((e: unknown) => (this.#o.log(`talk not read: ${e instanceof Error ? e.message : String(e)}`), undefined));
      // Stopped meanwhile: the messages are still kept, and the next process reads them.
      if (this.#stopped) return;
      const done = new Set(talk.said.map((s) => s.ts));
      const later = (this.#kept.get(key)?.said ?? []).filter((s) => !done.has(s.ts));
      if (later.length > 0) this.#kept.set(key, { ...talk, since: Date.now(), last: Date.now(), said: later });
      else this.#kept.delete(key);
      if (read !== undefined) this.#o.answer(read);
    } finally {
      this.#reading.delete(key);
      this.#arm(key);
    }
  }
}
