import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * A map that outlives the process: a JSON object file, written whole (tmp + rename) on every change. A value changed in
 * place is not seen: set it again.
 *
 * The file is read at the first use, never at construction: a standby process is built while the running one still works
 * and writes, so what it read then would be stale and its first write would undo the other's last ones.
 *
 * Without a file it is a plain map (checks). max keeps the newest entries only.
 */
export class KeptMap<V> {
  readonly #file: string | undefined;
  readonly #max: number;
  #loaded: Map<string, V> | undefined;

  constructor(file?: string, max = 500) {
    this.#file = file;
    this.#max = max;
  }

  get #map(): Map<string, V> {
    if (this.#loaded !== undefined) return this.#loaded;
    this.#loaded = new Map();
    if (this.#file === undefined) return this.#loaded;
    try {
      const raw: unknown = JSON.parse(readFileSync(this.#file, "utf8"));
      if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) this.#loaded = new Map(Object.entries(raw as Record<string, V>));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error(`kept ${this.#file} unreadable, starting empty: ${(error as Error).message}`);
    }
    return this.#loaded;
  }

  #save(): void {
    if (this.#file === undefined) return;
    try {
      mkdirSync(dirname(this.#file), { recursive: true });
      // Some hold short-lived reply tokens: only this user reads them.
      writeFileSync(`${this.#file}.tmp`, JSON.stringify(Object.fromEntries(this.#map)), { mode: 0o600 });
      renameSync(`${this.#file}.tmp`, this.#file);
    } catch (error) {
      console.error(`kept ${this.#file} not written: ${(error as Error).message}`);
    }
  }

  get size(): number {
    return this.#map.size;
  }
  has(key: string): boolean {
    return this.#map.has(key);
  }
  get(key: string): V | undefined {
    return this.#map.get(key);
  }
  set(key: string, value: V): this {
    this.#map.set(key, value);
    while (this.#map.size > this.#max) this.#map.delete(this.#map.keys().next().value as string);
    this.#save();
    return this;
  }
  delete(key: string): boolean {
    const had = this.#map.delete(key);
    if (had) this.#save();
    return had;
  }
  /** Drops every entry the test names, in one write. */
  prune(drop: (value: V, key: string) => boolean): void {
    const gone = [...this.#map].filter(([key, value]) => drop(value, key));
    for (const [key] of gone) this.#map.delete(key);
    if (gone.length > 0) this.#save();
  }
  entries(): [string, V][] {
    return [...this.#map];
  }
  values(): V[] {
    return [...this.#map.values()];
  }
}

/** Hands out kept maps by name; every part of the host that remembers something between events takes one. */
export type Keep = <V>(name: string, max?: number) => KeptMap<V>;
export const keepIn = (dir: string): Keep => <V>(name: string, max?: number) => new KeptMap<V>(join(dir, `${name}.json`), max);
/** Nothing outlives the process (checks). */
export const keepNothing: Keep = <V>(_name: string, max?: number) => new KeptMap<V>(undefined, max);
