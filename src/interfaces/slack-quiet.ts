import type { KeptMap } from "../durable/kept.ts";

/** One message people wrote in a channel, waiting to be read with the rest of its talk. */
export type Said = { ts: string; threadTs?: string; user: string; text: string; mention?: true };
/**
 * A talk with unread messages: a Slack thread (root), or a channel's own top-level talk. since: when the first one came, last: the latest.
 * reading: how many of them, from the first, are being read; later ones wait for the next reading.
 */
export type Talk = { channel: string; root?: string; code?: true; since: number; last: number; said: Said[]; reading?: number };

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
 * restart in between only delays it: the same ones are read again, and answer() is told the last of them, by which the host
 * knows an answer it already has.
 */
export class QuietTalks<T> {
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #reading = new Set<string>();
  #stopped = false;
  readonly #kept: KeptMap<Talk>;
  readonly #o: { read(talk: Talk): Promise<T | undefined>; answer(read: T, last: Said): void; busy(talk: Talk): boolean; log(message: string): void; quiet?: Quiet };

  constructor(kept: KeptMap<Talk>, options: { read(talk: Talk): Promise<T | undefined>; answer(read: T, last: Said): void; busy(talk: Talk): boolean; log(message: string): void; quiet?: Quiet }) {
    this.#kept = kept;
    this.#o = options;
  }

  /** On disk when it returns: Slack is told only then that the message arrived. */
  hear(key: string, where: Pick<Talk, "channel" | "root" | "code">, said: Said): void {
    const now = Date.now();
    const had = this.#kept.get(key);
    this.#kept.setForGood(key, { ...where, since: had?.since ?? now, last: now, said: [...(had?.said ?? []), said], ...(had?.reading === undefined ? {} : { reading: had.reading }) });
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
    let again = 0;
    try {
      const { reading = talk.said.length, ...rest } = talk;
      const batch = { ...rest, said: talk.said.slice(0, reading) };
      const last = batch.said.at(-1);
      if (talk.reading === undefined) this.#kept.setForGood(key, { ...talk, reading });
      const read = await this.#o.read(batch).catch((e: unknown) => (this.#o.log(`talk not read: ${e instanceof Error ? e.message : String(e)}`), undefined));
      // Stopped meanwhile: the messages are still kept, and the next process reads them.
      if (this.#stopped) return;
      // Handed on before it is forgotten.
      if (read !== undefined && last !== undefined) this.#o.answer(read, last);
      const later = (this.#kept.get(key)?.said ?? []).slice(reading);
      if (later.length > 0) this.#kept.set(key, { ...rest, since: Date.now(), last: Date.now(), said: later });
      else this.#kept.delete(key);
    } catch (e) {
      this.#o.log(`talk not handed on, tried again: ${e instanceof Error ? e.message : String(e)}`);
      again = BUSY_MS;
    } finally {
      this.#reading.delete(key);
      this.#arm(key, again);
    }
  }
}
