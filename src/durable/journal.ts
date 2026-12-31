import { appendFileSync, closeSync, existsSync, fdatasyncSync, fstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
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
    return this.entries(warn).map((entry) => entry.record);
  }

  /** Parsed records with the byte span of their line (newline excluded), for reading one back by offset later. */
  entries(warn: (message: string) => void): { record: unknown; offset: number; length: number }[] {
    if (!existsSync(this.path)) return [];
    const bytes = readFileSync(this.path);
    const entries: { record: unknown; offset: number; length: number }[] = [];
    let start = 0;
    for (let index = 0; start < bytes.length; index++) {
      const newline = bytes.indexOf(0x0a, start);
      const end = newline === -1 ? bytes.length : newline;
      const line = bytes.toString("utf8", start, end);
      if (line.trim() !== "") {
        try {
          entries.push({ record: JSON.parse(line), offset: start, length: end - start });
        } catch {
          warn(`${this.path}:${index + 1}: skipping unparseable line (torn write?)`);
        }
      }
      start = end + 1;
    }
    return entries;
  }

  /** Where the record's line landed: its byte offset and length, newline excluded. */
  append(record: unknown): { offset: number; length: number } {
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
    const line = JSON.stringify(record);
    const offset = fstatSync(this.#fd).size + prefix.length;
    const bytes = Buffer.from(prefix + line + "\n");
    const written = writeSync(this.#fd, bytes);
    if (written < bytes.length) {
      // A disk that fills up takes the part that fits and reports no error.
      this.#needsNewline = true;
      throw new Error(`${this.path}: only ${written} of ${bytes.length} bytes could be written`);
    }
    fdatasyncSync(this.#fd);
    return { offset, length: Buffer.byteLength(line) };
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
  /** The active week file parsed, valid while the file still has this size (this process is its only writer). */
  #active: { size: number; records: Partial<EventRecord>[]; spans: Map<string, Span> } | undefined;
  /** Event spans per older week file, so a fallback lookup parses each file once until it changes. */
  readonly #scanned = new Map<string, { size: number; mtimeMs: number; spans: Map<string, Span> }>();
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
    for (const record of this.#parsed().records) {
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
    return this.#parsed().records.slice();
  }

  /** Ids of every event in the active week file, done or not. */
  allIds(): Set<string> {
    return new Set(this.#parsed().spans.keys());
  }

  /** Where the latest body of this event sits in the active week file. */
  locate(id: string): EventLocator | undefined {
    const span = this.#parsed().spans.get(id);
    return span === undefined ? undefined : { week: this.#week, ...span };
  }

  /**
   * The event body at a locator, read without parsing the rest of its week file. Undefined when the bytes there are not that
   * event's record (an archive file another file was appended onto after a crashed rotation shifts offsets): the caller falls back to find.
   */
  read(at: EventLocator, id: string): Event | undefined {
    if (!/^\d{4}-W\d{2}$/.test(at.week)) return undefined;
    const name = `${at.week}.jsonl`;
    const path = [join(this.#options.dir, name), join(this.#options.archiveDir, name)].find((p) => existsSync(p));
    return path === undefined ? undefined : readEventAt(path, at, id);
  }

  /**
   * The event's latest body when it is in the active week file or the one before it: a source hands a message over again
   * within a day or so, and looking through every week for each new message would read years of them.
   */
  recent(id: string): Event | undefined {
    const at = this.locate(id);
    if (at !== undefined) return this.read(at, id);
    const { archiveDir } = this.#options;
    const last = existsSync(archiveDir) ? readdirSync(archiveDir).filter((n) => n.endsWith(".jsonl")).sort().at(-1) : undefined;
    if (last === undefined) return undefined;
    const path = join(archiveDir, last);
    const span = this.#spansOf(path).get(id);
    return span === undefined ? undefined : readEventAt(path, span, id);
  }

  /** The latest body of each id across the archived and active week files; later files win, as do later lines in a file. */
  find(ids: ReadonlySet<string>): Map<string, Event> {
    const where = new Map<string, { path: string } & Span>();
    if (ids.size === 0) return new Map();
    for (const dir of [this.#options.archiveDir, this.#options.dir]) {
      if (!existsSync(dir)) continue;
      for (const name of readdirSync(dir).filter((n) => n.endsWith(".jsonl")).sort()) {
        const path = join(dir, name);
        const spans = path === this.#file.path ? this.#parsed().spans : this.#spansOf(path);
        for (const id of ids) {
          const span = spans.get(id);
          if (span !== undefined) where.set(id, { path, ...span });
        }
      }
    }
    const found = new Map<string, Event>();
    for (const [id, at] of where) {
      const event = readEventAt(at.path, at, id);
      if (event !== undefined) found.set(id, event);
    }
    return found;
  }

  /** Returns where the record landed: the week file it went to (after any rotation) and its line's byte span. */
  append(record: EventRecord): EventLocator {
    const week = isoWeek(this.#options.now());
    if (week > this.#week) this.#rotate(week);
    const span = this.#file.append(record);
    const active = this.#active;
    if (active !== undefined && (span.offset === active.size || span.offset === active.size + 1)) {
      const copy = JSON.parse(JSON.stringify(record)) as EventRecord;
      active.records.push(copy);
      if (copy.kind === "event" || copy.kind === "released") active.spans.set(copy.event.id, span);
      active.size = span.offset + span.length + 1;
    } else {
      this.#active = undefined;
    }
    return { week: this.#week, ...span };
  }

  #parsed(): { records: Partial<EventRecord>[]; spans: Map<string, Span> } {
    const size = existsSync(this.#file.path) ? statSync(this.#file.path).size : 0;
    if (this.#active?.size === size) return this.#active;
    const records: Partial<EventRecord>[] = [];
    const spans = new Map<string, Span>();
    for (const { record, offset, length } of this.#file.entries(this.#options.warn)) {
      const r = record as Partial<EventRecord>;
      records.push(r);
      if ((r.kind === "event" || r.kind === "released") && r.event) spans.set(r.event.id, { offset, length });
    }
    this.#active = { size, records, spans };
    return this.#active;
  }

  #spansOf(path: string): Map<string, Span> {
    const { size, mtimeMs } = statSync(path);
    const cached = this.#scanned.get(path);
    if (cached?.size === size && cached.mtimeMs === mtimeMs) return cached.spans;
    const spans = new Map<string, Span>();
    for (const { record, offset, length } of new JsonlFile(path).entries(() => {})) {
      const r = record as Partial<EventRecord>;
      if ((r.kind === "event" || r.kind === "released") && r.event) spans.set(r.event.id, { offset, length });
    }
    this.#scanned.set(path, { size, mtimeMs, spans });
    return spans;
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
    this.#active = undefined;
  }
}

type Span = { offset: number; length: number };

/** A journaled event body's place: the week file it landed in and its line's byte span there. */
export type EventLocator = { week: string } & Span;

function readEventAt(path: string, at: Span, id: string): Event | undefined {
  if (!Number.isSafeInteger(at.offset) || !Number.isSafeInteger(at.length) || at.offset < 0 || at.length <= 0) return undefined;
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const bytes = Buffer.alloc(at.length);
    if (readSync(fd, bytes, 0, at.length, at.offset) !== at.length) return undefined;
    const record = JSON.parse(bytes.toString("utf8")) as Partial<EventRecord>;
    return (record.kind === "event" || record.kind === "released") && record.event?.id === id ? record.event : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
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
