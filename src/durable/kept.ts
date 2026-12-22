import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** The host's small state in its data directory: one SQLite file, one row per remembered entry. */
export const STATE_DB = "state.db";

const SCHEMA = `
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  CREATE TABLE IF NOT EXISTS kept (seq INTEGER PRIMARY KEY AUTOINCREMENT, map TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, UNIQUE (map, key)) STRICT;
  CREATE TABLE IF NOT EXISTS imported (map TEXT PRIMARY KEY) STRICT;
`;

const open = new Map<string, DatabaseSync>();
/** One connection per file and process. The wait covers the other process of a handover writing at the same moment. */
function database(file: string): DatabaseSync {
  const had = open.get(file);
  if (had !== undefined) return had;
  mkdirSync(dirname(file), { recursive: true });
  // A data directory restored from a backup has only the copy (src/backup/backup.ts).
  if (!existsSync(file) && existsSync(`${file}.snapshot`)) renameSync(`${file}.snapshot`, file);
  // Some entries are short-lived reply tokens: only this user reads them (SQLite gives -wal and -shm the same mode).
  closeSync(openSync(file, "a", 0o600));
  chmodSync(file, 0o600);
  const db = new DatabaseSync(file, { timeout: 5_000 });
  db.exec(SCHEMA);
  open.set(file, db);
  return db;
}

/** A consistent copy of the live database at `to`: copying the file itself can miss or tear what is still in the WAL. */
export function copyDatabase(file: string, to: string): void {
  rmSync(to, { force: true });
  const db = new DatabaseSync(file, { timeout: 5_000 });
  try {
    db.prepare("VACUUM INTO ?").run(to);
  } finally {
    db.close();
  }
  chmodSync(to, 0o600);
}

/**
 * A map that outlives the process: rows of the state database under this map's name, in insertion order. Values are JSON;
 * get hands out a copy, so a changed value is set again. Nothing is held in memory: a standby process is built while the
 * running one still works and writes, and both always see the rows as they are.
 *
 * Without a database it is a plain map (checks). max keeps the newest entries only. json: the files this map lived in before
 * the database, taken over once at the first use and left where they are for a rollback.
 */
export class KeptMap<V> {
  readonly #file: string | undefined;
  readonly #name: string;
  readonly #max: number;
  readonly #json: string[];
  readonly #memory = new Map<string, V>();
  #ready = false;

  constructor(name: string, options: { file?: string; max?: number; json?: string[] } = {}) {
    this.#name = name;
    this.#file = options.file;
    this.#max = options.max ?? 500;
    this.#json = options.json ?? [];
  }

  /** Runs one operation on the database; a failing one is logged and answers as if the map were empty. */
  #on<T>(what: string, run: (db: DatabaseSync) => T, otherwise: T): T {
    try {
      const db = database(this.#file as string);
      if (!this.#ready) {
        this.#import(db);
        this.#ready = true;
      }
      return run(db);
    } catch (error) {
      console.error(`kept ${this.#name} ${what} failed: ${(error as Error).message}`);
      return otherwise;
    }
  }

  #import(db: DatabaseSync): void {
    if (this.#json.length === 0 || db.prepare("SELECT 1 FROM imported WHERE map = ?").get(this.#name) !== undefined) return;
    db.exec("BEGIN IMMEDIATE");
    try {
      const add = db.prepare("INSERT INTO kept (map, key, value) VALUES (?, ?, ?) ON CONFLICT (map, key) DO NOTHING");
      for (const file of this.#json) {
        let raw: unknown;
        try {
          raw = JSON.parse(readFileSync(file, "utf8"));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error(`kept ${this.#name}: ${file} unreadable, not taken over: ${(error as Error).message}`);
          continue;
        }
        if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) for (const [key, value] of Object.entries(raw)) add.run(this.#name, key, JSON.stringify(value));
      }
      db.prepare("INSERT OR IGNORE INTO imported (map) VALUES (?)").run(this.#name);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  get size(): number {
    if (this.#file === undefined) return this.#memory.size;
    return this.#on("read", (db) => Number(db.prepare("SELECT count(*) AS n FROM kept WHERE map = ?").get(this.#name)?.["n"] ?? 0), 0);
  }
  has(key: string): boolean {
    return this.get(key) !== undefined;
  }
  get(key: string): V | undefined {
    if (this.#file === undefined) return this.#memory.get(key);
    return this.#on("read", (db) => {
      const row = db.prepare("SELECT value FROM kept WHERE map = ? AND key = ?").get(this.#name, key);
      return row === undefined ? undefined : (JSON.parse(String(row["value"])) as V);
    }, undefined);
  }
  set(key: string, value: V): this {
    if (this.#file === undefined) {
      this.#memory.set(key, value);
      while (this.#memory.size > this.#max) this.#memory.delete(this.#memory.keys().next().value as string);
      return this;
    }
    this.#on("write", (db) => {
      db.prepare("INSERT INTO kept (map, key, value) VALUES (?, ?, ?) ON CONFLICT (map, key) DO UPDATE SET value = excluded.value").run(this.#name, key, JSON.stringify(value));
      db.prepare("DELETE FROM kept WHERE map = ? AND seq <= (SELECT seq FROM kept WHERE map = ? ORDER BY seq DESC LIMIT 1 OFFSET ?)").run(this.#name, this.#name, this.#max);
    }, undefined);
    return this;
  }
  delete(key: string): boolean {
    if (this.#file === undefined) return this.#memory.delete(key);
    return this.#on("write", (db) => Number(db.prepare("DELETE FROM kept WHERE map = ? AND key = ?").run(this.#name, key).changes) > 0, false);
  }
  /** Drops every entry the test names. */
  prune(drop: (value: V, key: string) => boolean): void {
    for (const [key, value] of this.entries()) if (drop(value, key)) this.delete(key);
  }
  /** Oldest first. */
  entries(): [string, V][] {
    if (this.#file === undefined) return [...this.#memory];
    return this.#on("read", (db) => db.prepare("SELECT key, value FROM kept WHERE map = ? ORDER BY seq").all(this.#name).map((row): [string, V] => [String(row["key"]), JSON.parse(String(row["value"])) as V]), []);
  }
  values(): V[] {
    return this.entries().map(([, value]) => value);
  }
}

/** Hands out kept maps by name; every part of the host that remembers something between events takes one. json: see KeptMap. */
export type Keep = <V>(name: string, max?: number, json?: string) => KeptMap<V>;
/** The maps of one data directory, in its state database. kept/<name>.json is where they were for the version before it. */
export const keepIn = (dir: string): Keep => <V>(name: string, max?: number, json?: string) =>
  new KeptMap<V>(name, { file: join(dir, STATE_DB), ...(max === undefined ? {} : { max }), json: [json ?? join(dir, "kept", `${name}.json`)] });
/** Nothing outlives the process (checks). */
export const keepNothing: Keep = <V>(name: string, max?: number) => new KeptMap<V>(name, max === undefined ? {} : { max });
