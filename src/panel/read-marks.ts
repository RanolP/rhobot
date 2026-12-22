import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Event } from "../orchestrator/event.ts";

type Entry = { direction: "in" | "out"; event: Event; importedFrom?: string };

const SAID = new Set(["message", "file", "widget"]);
/** What counts as something to read: what rhobot said, not reactions, progress drafts, system lines or history copied in. */
export const readable = (e: Entry): boolean => e.direction === "out" && e.importedFrom === undefined && SAID.has(e.event.type) && (e.event.payload as { progress?: unknown } | null)?.progress === undefined;

/** rhobot's messages after the mark, oldest first, and how many log entries back the first one sits (0: nothing unread). */
export function unreadOf(log: readonly Entry[], readAt: string): { count: number; back: number } {
  let count = 0;
  let back = 0;
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i] as Entry;
    if (!readable(e) || e.event.createdAt <= readAt) continue;
    count++;
    back = log.length - i;
  }
  return { count, back };
}

/**
 * How far the user has read each web chat thread: the time of the last message seen. It lives on the server so a reload
 * or another browser agrees. A thread never marked counts from when the store was first made, so old history is not unread.
 */
export class ReadMarks {
  #file: string | undefined;
  #since: string;
  #read: Record<string, string> = {};
  /** By thread, then by card news message: how many of its cards have been seen, from the first. */
  #cards: Record<string, Record<string, number>> = {};

  constructor(file?: string, log: (message: string) => void = () => {}, now = new Date()) {
    this.#file = file;
    this.#since = now.toISOString();
    if (file === undefined) return;
    try {
      const saved = JSON.parse(readFileSync(file, "utf8")) as { since?: unknown; read?: unknown; cards?: unknown };
      if (typeof saved.since === "string") this.#since = saved.since;
      if (typeof saved.read === "object" && saved.read !== null) this.#read = saved.read as Record<string, string>;
      if (typeof saved.cards === "object" && saved.cards !== null) this.#cards = saved.cards as Record<string, Record<string, number>>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") log(`read marks ${file} unreadable, starting over: ${(error as Error).message}`);
      this.#save();
    }
  }

  at(threadId: string): string {
    return this.#read[threadId] ?? this.#since;
  }

  /** Everything up to this message is read. Reading only moves forward: a slow tab cannot unread what another has read. */
  read(threadId: string, upTo: string): void {
    if (upTo <= this.at(threadId)) return;
    this.#read[threadId] = upTo;
    this.#save();
  }

  /** This message and all after it are unread again. */
  unread(threadId: string, from: string): void {
    this.#read[threadId] = new Date(Date.parse(from) - 1).toISOString();
    this.#save();
  }

  /** Cards seen by message id, for one thread. */
  cards(threadId: string): Readonly<Record<string, number>> {
    return this.#cards[threadId] ?? {};
  }

  /** The first `seen` cards of this message have been seen; like reading, it only moves forward. */
  sawCards(threadId: string, messageId: string, seen: number): void {
    if (seen <= (this.cards(threadId)[messageId] ?? 0)) return;
    this.#cards[threadId] = { ...this.cards(threadId), [messageId]: seen };
    this.#save();
  }

  #save(): void {
    if (this.#file === undefined) return;
    mkdirSync(dirname(this.#file), { recursive: true });
    writeFileSync(`${this.#file}.tmp`, JSON.stringify({ since: this.#since, read: this.#read, cards: this.#cards }));
    renameSync(`${this.#file}.tmp`, this.#file);
  }
}
