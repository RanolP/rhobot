import { watch, type FSWatcher } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, join } from "node:path";
import type { Rule } from "../orchestrator/pipeline.ts";
import type { EventInput } from "../orchestrator/event.ts";
import type { SourceStatus } from "./status.ts";

export type FileSource = { path: string; recursive?: boolean };
export const FILE_EVENT = "file.changed";
export const FILE_SOURCE = "FileWatcher";

/**
 * Event source: fs.watch per configured root. Emits file.changed { root, path, change: "add" | "change" | "remove" }.
 * Nothing is persisted: the filesystem is its own state, and changes made while rhobot is down are not reported.
 */
export class FileWatcher {
  readonly #emit: (input: EventInput) => void;
  readonly #log: (message: string) => void;
  readonly #watchers = new Map<string, FSWatcher>();
  readonly #errors = new Map<string, { at: string; error: string }>();
  readonly #changedAt = new Map<string, string>();
  #roots: readonly FileSource[] = [];

  constructor(options: { emit: (input: EventInput) => void; log: (message: string) => void }) {
    this.#emit = options.emit;
    this.#log = options.log;
  }

  /** Makes the watched set equal to entries: new roots start, removed or changed ones stop, the rest keep running. */
  configure(entries: readonly FileSource[]): void {
    this.#roots = entries;
    const wanted = new Map(entries.map((entry) => [JSON.stringify([entry.path, entry.recursive === true]), entry]));
    for (const [key, watcher] of this.#watchers) {
      if (wanted.has(key)) continue;
      watcher.close();
      this.#watchers.delete(key);
    }
    for (const [key, entry] of wanted) {
      if (this.#watchers.has(key)) continue;
      try {
        const watcher = watch(entry.path, { recursive: entry.recursive === true }, (kind, name) => void this.#changed(entry.path, kind, name));
        watcher.on("error", (error) => {
          this.#errors.set(entry.path, { at: new Date().toISOString(), error: error.message });
          this.#log(`file watch ${entry.path}: ${error.message}`);
        });
        this.#watchers.set(key, watcher);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.#errors.set(entry.path, { at: new Date().toISOString(), error: message });
        this.#log(`file watch ${entry.path} not started: ${message}`);
      }
    }
  }

  stop(): void {
    this.configure([]);
  }

  /** Per watched root: the time of its last reported change (a watcher does not poll) and its last error. */
  status(): SourceStatus[] {
    return this.#roots.map((root) => {
      const at = this.#changedAt.get(root.path);
      const error = this.#errors.get(root.path);
      return { source: FILE_SOURCE, target: root.path, ...(at ? { lastPollAt: at } : {}), ...(error ? { lastError: error.error } : {}) };
    });
  }

  async #changed(root: string, kind: string, name: string | Buffer | null): Promise<void> {
    // macOS FSEvents reports the watched directory's own creation (as its basename) just after watching starts; that is not a change inside it.
    if (name !== null && String(name) === basename(root) && (await stat(root).then((s) => s.isDirectory(), () => false)) && (await stat(join(root, String(name))).then(() => false, () => true))) return;
    const path = name === null || String(name) === "" ? root : join(root, String(name));
    let change: "add" | "change" | "remove" = "change";
    if (kind === "rename") change = await stat(path).then(() => "add" as const, () => "remove" as const);
    this.#changedAt.set(root, new Date().toISOString());
    this.#emit({ type: FILE_EVENT, payload: { root, path, change } });
  }
}

/** Official rule: file.changed events of one watched root are held until quietMs without news (or maxWaitMs since the first), then arrive as one batch. */
export function fileDebounce(quietMs = 2000, maxWaitMs = 30_000): Rule {
  return {
    name: "file-debounce",
    evaluate: (event) => {
      const root = (event.payload as { root?: unknown } | null)?.root;
      return event.type === FILE_EVENT && typeof root === "string" ? { key: `file:${root}`, quietMs, maxWaitMs } : "pass";
    },
  };
}
