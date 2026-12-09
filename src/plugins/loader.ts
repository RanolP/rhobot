import { watch, type FSWatcher } from "node:fs";
import { mkdir, readdir, stat } from "node:fs/promises";
import { extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isInterface, type Interface } from "../interfaces/interface.ts";
import { isRule, type Rule } from "../orchestrator/pipeline.ts";

const EXTENSIONS = new Set([".js", ".mjs"]);

/**
 * Optional lifecycle on a plugin's default export. A plugin that holds anything outside itself (a server, a timer, a listener)
 * acquires it in start() and releases it in dispose(), not at module top level: the loader cannot unload a module, but it
 * does call dispose() on the old version before start() on the new one, so a reload never leaves two versions running.
 */
export type Lifecycle = { start?(): void | Promise<void>; dispose?(): void | Promise<void> };

const lifecycleOf = (plugin: unknown): Lifecycle => {
  const p = plugin as Record<string, unknown>;
  return {
    ...(typeof p["start"] === "function" ? { start: () => (p["start"] as () => unknown).call(plugin) as void | Promise<void> } : {}),
    ...(typeof p["dispose"] === "function" ? { dispose: () => (p["dispose"] as () => unknown).call(plugin) as void | Promise<void> } : {}),
  };
};

/**
 * One .js file = one interface or one pipeline rule (default export; a rule has name and evaluate, an interface name, describe and deliver;
 * either may add start and dispose, see Lifecycle). Edits reload without restart: fs.watch plus a ?v=<mtime-size> query so import()
 * bypasses the module cache. Old module instances are never freed (ESM cannot unload), an accepted cost for a dev-time reload;
 * dispose() is what releases what they held.
 */
export class PluginDirectory {
  readonly #dir: string;
  readonly #log: (message: string) => void;
  readonly #interfaces = new Map<string, Interface>();
  readonly #rules = new Map<string, Rule>();
  readonly #versions = new Map<string, string>();
  readonly #lifecycles = new Map<string, Lifecycle>();
  #watcher: FSWatcher | undefined;
  /** Serializes syncs so a slow import of an old version cannot land after a newer one. */
  #chain: Promise<void> = Promise.resolve();

  constructor(dir: string, log: (message: string) => void = (message) => console.error(message)) {
    this.#dir = dir;
    this.#log = log;
  }

  get interfaces(): readonly Interface[] {
    return [...this.#interfaces.values()];
  }

  /** In load order: sorted by file name, so a rule's place is chosen by naming it (10-spam.js before 20-debounce.js). */
  get rules(): readonly Rule[] {
    return [...this.#rules.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, rule]) => rule);
  }

  async start(): Promise<void> {
    await mkdir(this.#dir, { recursive: true });
    // Watch before the first scan so a file written in between is not missed.
    this.#watcher = watch(this.#dir, (_event, name) => {
      if (name === null) void this.#scan();
      else if (EXTENSIONS.has(extname(name))) this.#enqueue(name);
    });
    await this.#scan();
  }

  /** Stops watching and disposes every loaded plugin; resolves once their dispose() calls have finished. */
  stop(): Promise<void> {
    this.#watcher?.close();
    this.#watcher = undefined;
    this.#chain = this.#chain.then(async () => {
      for (const name of [...this.#lifecycles.keys()]) await this.#dispose(name);
    });
    return this.#chain;
  }

  async #dispose(name: string): Promise<void> {
    const lifecycle = this.#lifecycles.get(name);
    this.#lifecycles.delete(name);
    this.#interfaces.delete(name);
    this.#rules.delete(name);
    try {
      await lifecycle?.dispose?.();
    } catch (error) {
      this.#log(`plugin ${name} dispose failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Resolves once every queued sync has finished. */
  settled(): Promise<void> {
    return this.#chain;
  }

  async #scan(): Promise<void> {
    for (const name of await readdir(this.#dir)) {
      if (EXTENSIONS.has(extname(name))) this.#enqueue(name);
    }
    await this.#chain;
  }

  #enqueue(name: string): void {
    this.#chain = this.#chain.then(() => this.#sync(name));
  }

  async #sync(name: string): Promise<void> {
    const path = join(this.#dir, name);
    let version: string;
    try {
      const info = await stat(path);
      version = `${info.mtimeMs}-${info.size}`;
    } catch {
      this.#versions.delete(name);
      await this.#dispose(name);
      return;
    }
    if (this.#versions.get(name) === version) return;
    // Recorded even on failure: a broken file is reported once, and the last good version keeps serving.
    this.#versions.set(name, version);
    let found: unknown;
    try {
      const mod: unknown = await import(`${pathToFileURL(path).href}?v=${version}`);
      found = typeof mod === "object" && mod !== null && "default" in mod ? mod.default : undefined;
      if (!isRule(found) && !isInterface(found)) throw new Error("default export is neither an interface { name, describe, deliver } nor a rule { name, evaluate }");
    } catch (error) {
      this.#log(`plugin ${name} not loaded: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    // The new version is valid: the old one releases what it holds before the new one acquires it.
    await this.#dispose(name);
    const lifecycle = lifecycleOf(found);
    try {
      await lifecycle.start?.();
    } catch (error) {
      this.#log(`plugin ${name} not started: ${error instanceof Error ? error.message : String(error)}`);
      try {
        await lifecycle.dispose?.();
      } catch {
        // Already reported as not started; a dispose that also fails adds nothing.
      }
      return;
    }
    this.#lifecycles.set(name, lifecycle);
    if (isInterface(found)) this.#interfaces.set(name, found);
    else if (isRule(found)) this.#rules.set(name, found);
  }
}
