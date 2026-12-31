import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** The core's file in the data directory: what came in, what was done about it, and what each thread read. */
export const STORE_DB = "store.db";

const WAIT_MS = 5_000;
/** The low byte of an error code; the rest says why it was busy. */
const SQLITE_BUSY = 5;

/**
 * Rows point at each other by id only: seq is the order within this file, and a thread moved to another host gets new ones.
 * Columns are only ever added, so the version before still reads the file after a rollback.
 *
 * synchronous=FULL: a commit is on the drive when it returns. macOS keeps an fsync in the drive's own cache, and only
 * fullfsync goes past it; SQLite leaves that off, which would be weaker than the journal's fdatasync (node asks for it there).
 */
const SCHEMA = `
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = FULL;
  PRAGMA fullfsync = ON;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS call (
    id TEXT PRIMARY KEY, dest TEXT NOT NULL, turn TEXT REFERENCES call(id),
    op TEXT NOT NULL, uses TEXT NOT NULL, input TEXT NOT NULL,
    state TEXT NOT NULL, output TEXT, saved TEXT,
    attempt INTEGER NOT NULL DEFAULT 0, retry_at INTEGER, node TEXT, lease INTEGER
  ) STRICT;
  CREATE TABLE IF NOT EXISTS event (
    seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, body TEXT NOT NULL,
    dest TEXT, call TEXT REFERENCES call(id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS event_waiting ON event (dest, seq) WHERE call IS NULL;
  CREATE TABLE IF NOT EXISTS touch (
    thread TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, at INTEGER NOT NULL,
    PRIMARY KEY (thread, kind, name, at)
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS journal (file TEXT PRIMARY KEY, size INTEGER NOT NULL) STRICT, WITHOUT ROWID;
`;

/** id: the source's own ("telegram:81"), so one handed over twice is known. dest: "thread:ab12", "interface:TelegramDM"; absent until it is routed. */
export type StoredEvent = { id: string; body: unknown; dest?: string };
/** uses: the capabilities it runs with. turn: the call it was made in. */
export type NewCall = { id: string; dest: string; op: string; input: unknown; uses?: readonly unknown[]; turn?: string };
export type Outcome = { state: "done" | "failed" | "interrupted"; output?: unknown };
/** That a thread read something, never what it said: a tool, an event's source, another thread or a note, by name. at: ms. */
export type Touch = { thread: string; kind: "tool" | "source" | "thread" | "note"; name: string; at: number };

/** Puts what was written to a file, or the names in a folder, on the drive. */
function flush(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * A data directory restored from a backup has only the copy (src/backup/backup.ts), which gets the store's name back. It is on
 * the drive before the first message is taken: a power cut must not take the ground from under what is kept after it.
 */
function restore(file: string): void {
  const copy = `${file}.snapshot`;
  if (existsSync(file)) return;
  // SQLite would replay such a WAL over the copy and ruin both. Looked for before the copy: a process that restored first has a WAL, but no copy.
  if (existsSync(`${file}-wal`) && existsSync(copy)) throw new Error(`${file}-wal is from another store than the copy beside it. Fix: move it out of the folder, or restore the backup into an empty one.`);
  if (!existsSync(copy)) return;
  try {
    flush(copy);
    renameSync(copy, file);
  } catch (error) {
    // Another process that starts at the same moment was first.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  flush(dirname(file));
}

/** The store's database, made when it is not there yet. Only the core has it: what others may do with it is a method here or in mirror.ts. */
export function openStore(file: string): DatabaseSync {
  mkdirSync(dirname(file), { recursive: true });
  restore(file);
  // Messages are private: only this user reads them (SQLite gives -wal and -shm the same mode). Never opened when it is there:
  // closing it again would drop the locks this process's other connections hold on it.
  if (!existsSync(file)) closeSync(openSync(file, "a", 0o600));
  chmodSync(file, 0o600);
  // The wait covers the other process of a handover writing at the same moment.
  const db = new DatabaseSync(file, { timeout: WAIT_MS });
  // Turning a new file to WAL does not wait like the rest: of two processes that open it at once, one is told it is locked.
  for (const end = Date.now() + WAIT_MS; ; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)) {
    try {
      db.exec(SCHEMA);
      return db;
    } catch (error) {
      if (((error as { errcode?: number }).errcode ?? 0) % 256 === SQLITE_BUSY && Date.now() < end) continue;
      db.close();
      throw error;
    }
  }
}

/** Runs it as one step: all of it is on disk or none. Inside another it is part of that one. */
export function together<T>(db: DatabaseSync, run: () => T): T {
  if (db.isTransaction) return run();
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = run();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

/** Writes down what threads read, all of it in one step. */
export function writeTouches(db: DatabaseSync, touches: readonly Touch[]): void {
  together(db, () => {
    const put = db.prepare("INSERT INTO touch (thread, kind, name, at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING");
    for (const { thread, kind, name, at } of touches) put.run(thread, kind, name, at);
  });
}

/**
 * What the core remembers. Every write is on disk when the method returns, so a caller may tell the source it has the
 * message. Synchronous on purpose: callers order what they do next after it. A write that fails throws; nothing is half written.
 */
export class Store {
  readonly #db: DatabaseSync;

  constructor(file: string) {
    this.#db = openStore(file);
  }

  /** Keeps an event; false when one with this id is already here (what is here stays). */
  accept({ id, body, dest }: StoredEvent): boolean {
    return Number(this.#db.prepare("INSERT INTO event (id, body, dest) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING").run(id, JSON.stringify(body ?? null), dest ?? null).changes) > 0;
  }

  /** The events for dest that no finished call took yet, in the order they came. */
  waiting(dest: string): StoredEvent[] {
    return this.#db.prepare("SELECT id, body FROM event WHERE dest = ? AND call IS NULL ORDER BY seq").all(dest).map((row) => ({ id: String(row["id"]), body: JSON.parse(String(row["body"])) as unknown, dest }));
  }

  /** Writes down that a call starts, before it does anything. Returns which attempt this is, or undefined when it is already done: then it must not run. */
  begin({ id, dest, op, input, uses = [], turn }: NewCall): number | undefined {
    const row = this.#db.prepare(`
      INSERT INTO call (id, dest, turn, op, uses, input, state, attempt) VALUES (?, ?, ?, ?, ?, ?, 'running', 1)
      ON CONFLICT (id) DO UPDATE SET state = 'running', attempt = attempt + 1 WHERE state <> 'done'
      RETURNING attempt`).get(id, dest, turn ?? null, op, JSON.stringify(uses), JSON.stringify(input ?? null));
    return row === undefined ? undefined : Number(row["attempt"]);
  }

  /** Ends a running call and, when it is done, takes the events it answered, all in one step: a crash leaves both or neither. */
  finish(id: string, { state, output }: Outcome, events: readonly string[] = []): void {
    together(this.#db, () => {
      const ended = this.#db.prepare("UPDATE call SET state = ?, output = ? WHERE id = ? AND state = 'running'").run(state, output === undefined ? null : JSON.stringify(output), id);
      if (Number(ended.changes) === 0) throw new Error(`call ${id} is not running`);
      if (state !== "done") return;
      const take = this.#db.prepare("UPDATE event SET call = ? WHERE id = ? AND call IS NULL");
      for (const event of events) if (Number(take.run(id, event).changes) === 0) throw new Error(`event ${event} is not waiting, so call ${id} cannot take it`);
    });
  }

  /** Writes down that a thread read something. The same one twice is one. */
  touch(touch: Touch): void {
    writeTouches(this.#db, [touch]);
  }

  /** What a thread read, oldest first. */
  touches(thread: string): Touch[] {
    return this.#db.prepare("SELECT kind, name, at FROM touch WHERE thread = ? ORDER BY at, kind, name").all(thread).map((row) => ({ thread, kind: String(row["kind"]) as Touch["kind"], name: String(row["name"]), at: Number(row["at"]) }));
  }

  close(): void {
    this.#db.close();
  }
}
