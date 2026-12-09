import { appendFileSync, closeSync, existsSync, fdatasyncSync, fstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, renameSync, rmSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Event } from "../orchestrator/event.ts";

/**
 * Append-only JSONL file. Every append is on disk (datasync) before it returns, so a crash never loses a
 * record the caller already moved past. Synchronous on purpose: callers order their side effects after it.
 */
export class JsonlFile {
  readonly path: string;
  #fd: number | undefined;
  #needsNewline = false;

  constructor(path: string) {
    this.path = path;
  }

  /** Parsed records; a line that does not parse (a torn write from a crash) is skipped with a warning. */
  read(warn: (message: string) => void): unknown[] {
    if (!existsSync(this.path)) return [];
    const text = readFileSync(this.path, "utf8");
    const records: unknown[] = [];
    for (const [index, line] of text.split("\n").entries()) {
      if (line.trim() === "") continue;
      try {
        records.push(JSON.parse(line));
      } catch {
        warn(`${this.path}:${index + 1}: skipping unparseable line (torn write?)`);
      }
    }
    return records;
  }

  append(record: unknown): void {
    if (this.#fd === undefined) {
      mkdirSync(dirname(this.path), { recursive: true });
      this.#fd = openSync(this.path, "a+");
      // A torn last line (crash mid-write) has no newline; remember to terminate it before the next record.
      const size = fstatSync(this.#fd).size;
      const last = Buffer.alloc(1);
      this.#needsNewline = size > 0 && readSync(this.#fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
    }
    // Without the newline the next record would glue onto a torn last line.
    const prefix = this.#needsNewline ? "\n" : "";
    this.#needsNewline = false;
    writeSync(this.#fd, prefix + JSON.stringify(record) + "\n");
    fdatasyncSync(this.#fd);
  }

  close(): void {
    if (this.#fd !== undefined) closeSync(this.#fd);
    this.#fd = undefined;
  }
}

/** ISO week (UTC) of a timestamp, as "YYYY-Www". */
export function isoWeek(ms: number): string {
  const d = new Date(ms);
  const day = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const thursday = day + (3 - ((new Date(day).getUTCDay() + 6) % 7)) * 86_400_000;
  const year = new Date(thursday).getUTCFullYear();
  const week = Math.floor((thursday - Date.UTC(year, 0, 1)) / 86_400_000 / 7) + 1;
  return `${year}-W${String(week).padStart(2, "0")}`;
}

/** Moves a file into dir; when the name is already there (an earlier archive), the content is appended to it. */
export function moveInto(source: string, dir: string): void {
  if (!existsSync(source)) return;
  mkdirSync(dir, { recursive: true });
  const target = join(dir, basename(source));
  if (existsSync(target)) {
    appendFileSync(target, readFileSync(source));
    rmSync(source);
  } else {
    renameSync(source, target);
  }
}

export type EventRecord =
  | { kind: "event"; event: Event }
  | { kind: "routed"; id: string; destination: string }
  /** A pipeline rule discarded the event before routing. */
  | { kind: "dropped"; id: string }
  /** A debounce buffer was released as one batch event: the members are finished, the batch event takes over (one record, so a crash cannot keep both). */
  | { kind: "released"; ids: string[]; event: Event };

/** An event in the week file that has no "done" record in its destination journal. */
export type UnfinishedEvent = {
  event: Event;
  /** Recorded destination; present means the router must not be asked again. */
  destination?: string;
};

export type EventJournalOptions = {
  /** <dataDir>/events */
  dir: string;
  /** <dataDir>/archive/events */
  archiveDir: string;
  now: () => number;
  warn: (message: string) => void;
  /** Ids already done at a destination, from its delivery journal. */
  doneIds: (destination: string) => ReadonlySet<string>;
};

/**
 * <dir>/<YYYY>-W<ww>.jsonl: the weekly event journal. The first append of a new ISO week opens the new file, copies
 * every unfinished event into it, and archives the old file, so an old week file only ever holds history.
 */
export class EventJournal {
  readonly #options: EventJournalOptions;
  #week: string;
  #file: JsonlFile;
  /** Unfinished events in original order, as found on disk at construction. */
  readonly pending: UnfinishedEvent[];

  constructor(options: EventJournalOptions) {
    this.#options = options;
    const names = existsSync(options.dir) ? readdirSync(options.dir).filter((n) => n.endsWith(".jsonl")).sort() : [];
    // Leftovers of a rotation that crashed after writing the new file: the newest file carries everything unfinished.
    for (const name of names.slice(0, -1)) moveInto(join(options.dir, name), options.archiveDir);
    const newest = names.at(-1);
    this.#week = newest === undefined ? isoWeek(options.now()) : newest.slice(0, -".jsonl".length);
    this.#file = new JsonlFile(join(options.dir, `${this.#week}.jsonl`));
    this.pending = this.unfinished();
  }

  /** Reads the active week file; an event is unfinished until its destination journal says done. */
  unfinished(): UnfinishedEvent[] {
    const byId = new Map<string, UnfinishedEvent>();
    for (const record of this.#file.read(this.#options.warn) as Partial<EventRecord>[]) {
      if (record.kind === "event" && record.event) byId.set(record.event.id, { event: record.event });
      else if (record.kind === "routed" && record.destination !== undefined) {
        const entry = byId.get(record.id ?? "");
        if (entry) entry.destination = record.destination;
      } else if (record.kind === "dropped" && record.id !== undefined) byId.delete(record.id);
      else if (record.kind === "released" && record.event) {
        for (const id of record.ids ?? []) byId.delete(id);
        byId.set(record.event.id, { event: record.event });
      }
    }
    const done = new Map<string, ReadonlySet<string>>();
    return [...byId.values()].filter(({ event, destination }) => {
      if (destination === undefined) return true;
      if (!done.has(destination)) done.set(destination, this.#options.doneIds(destination));
      return !done.get(destination)?.has(event.id);
    });
  }

  /** Every record of the active week file, oldest first. */
  records(): Partial<EventRecord>[] {
    return this.#file.read(() => {}) as Partial<EventRecord>[];
  }

  /** Ids of every event in the active week file, done or not. */
  allIds(): Set<string> {
    const ids = new Set<string>();
    for (const record of this.#file.read(() => {}) as Partial<EventRecord>[]) { // torn lines were already warned about
      if ((record.kind === "event" || record.kind === "released") && record.event) ids.add(record.event.id);
    }
    return ids;
  }

  append(record: EventRecord): void {
    const week = isoWeek(this.#options.now());
    if (week > this.#week) this.#rotate(week);
    this.#file.append(record);
  }

  #rotate(week: string): void {
    const carried = this.unfinished();
    const old = this.#file;
    const next = new JsonlFile(join(this.#options.dir, `${week}.jsonl`));
    for (const { event, destination } of carried) {
      next.append({ kind: "event", event } satisfies EventRecord);
      if (destination !== undefined) next.append({ kind: "routed", id: event.id, destination } satisfies EventRecord);
    }
    old.close();
    moveInto(old.path, this.#options.archiveDir);
    this.#file = next;
    this.#week = week;
  }
}

export type DeliveryRecord =
  | { kind: "attempt"; id: string }
  | { kind: "emitted"; parentId: string; childId: string }
  | { kind: "done"; id: string };

/** What one destination journal says, computed fresh from disk. */
export type DeliveryState = {
  done: Set<string>;
  attempts: Map<string, number>;
  /** parentId -> childIds, for parents that are not done. */
  emitted: Map<string, Set<string>>;
};

type Open = { file: JsonlFile; emitted: Map<string, Set<string>> };

/**
 * <dir>/<destination>.jsonl per destination. In memory it holds only the emitted children of parents that are
 * still being delivered; everything else is read from disk on demand, so nothing grows with the number of done events.
 */
export class DeliveryJournals {
  readonly #dir: string;
  readonly #archiveDir: string;
  readonly #warn: (message: string) => void;
  readonly #open = new Map<string, Open>();

  constructor(dir: string, archiveDir: string, warn: (message: string) => void) {
    this.#dir = dir;
    this.#archiveDir = archiveDir;
    this.#warn = warn;
  }

  /** Destination strings contain ":"; this keeps the file name portable and never "." or "..". */
  #name(destination: string): string {
    return `${encodeURIComponent(destination).replace(/^\./, "%2E")}.jsonl`;
  }

  /** Reads the active journal and, if the destination was archived, the archived one (its done records still count). */
  scan(destination: string): DeliveryState {
    const state: DeliveryState = { done: new Set(), attempts: new Map(), emitted: new Map() };
    const name = this.#name(destination);
    for (const dir of [this.#archiveDir, this.#dir]) {
      for (const record of new JsonlFile(join(dir, name)).read(this.#warn) as Partial<DeliveryRecord>[]) {
        if (record.kind === "attempt" && record.id !== undefined) state.attempts.set(record.id, (state.attempts.get(record.id) ?? 0) + 1);
        else if (record.kind === "done" && record.id !== undefined) {
          state.done.add(record.id);
          state.emitted.delete(record.id);
        } else if (record.kind === "emitted" && record.parentId !== undefined && record.childId !== undefined) {
          const children = state.emitted.get(record.parentId) ?? new Set();
          children.add(record.childId);
          state.emitted.set(record.parentId, children);
        }
      }
    }
    return state;
  }

  /** Starts tracking emitted children of a parent found unfinished at startup. */
  adopt(destination: string, parentId: string, children: ReadonlySet<string>): void {
    const open = this.#handle(destination);
    open.emitted.set(parentId, new Set([...(open.emitted.get(parentId) ?? []), ...children]));
  }

  attempt(destination: string, id: string): void {
    this.#handle(destination).file.append({ kind: "attempt", id } satisfies DeliveryRecord);
  }

  hasEmitted(destination: string, parentId: string, childId: string): boolean {
    return this.#handle(destination).emitted.get(parentId)?.has(childId) ?? false;
  }

  /** Written before the child is enqueued. */
  recordEmitted(destination: string, parentId: string, childId: string): void {
    const open = this.#handle(destination);
    open.file.append({ kind: "emitted", parentId, childId } satisfies DeliveryRecord);
    const children = open.emitted.get(parentId) ?? new Set();
    children.add(childId);
    open.emitted.set(parentId, children);
  }

  done(destination: string, id: string): void {
    const open = this.#handle(destination);
    open.file.append({ kind: "done", id } satisfies DeliveryRecord);
    open.emitted.delete(id);
  }

  /** Parents currently tracked in memory; bounded by events in flight, not by history. */
  tracked(): number {
    let total = 0;
    for (const open of this.#open.values()) total += open.emitted.size;
    return total;
  }

  /** Moves the destination's journal to the archive. */
  archive(destination: string): void {
    this.#open.get(destination)?.file.close();
    this.#open.delete(destination);
    moveInto(join(this.#dir, this.#name(destination)), this.#archiveDir);
  }

  #handle(destination: string): Open {
    let open = this.#open.get(destination);
    if (!open) {
      open = { file: new JsonlFile(join(this.#dir, this.#name(destination))), emitted: new Map() };
      this.#open.set(destination, open);
    }
    return open;
  }
}
