// Which check files already passed on exactly what they would read now. A pass is kept with every input the check was seen to
// read (check-trace.ts) and that input's state; it stands in for a run only while each of them is still in that state. Inputs
// are kept relative to the checkout, so a thread's worktree and the release made from it share passes. Failures are never kept.
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, normalize, relative } from "node:path";
import type { InputKind } from "./check-trace.ts";

/** What a check read, relative to the checkout (absolute for a program outside it), and its state after the run. */
export type Input = [kind: InputKind, path: string, state: string];
export type Pass = { harness: string; at: number; ms: number; inputs: Input[] };

export const CACHE_DIR = join(homedir(), "Library", "Caches", "rhobot-check");
/** What the trace cannot see (the system, the user's own git config) may change too: a pass older than this runs again. */
export const PASS_LIFE_MS = 7 * 24 * 60 * 60_000;
/** Kept per check file: threads work on different versions side by side. */
const KEEP = 8;

const sha = (data: string | Buffer) => createHash("sha1").update(data).digest("base64url");
/** Not part of the sources: installs, git's own files, scratch folders and tsc's state. */
const skipped = (name: string) => name === "node_modules" || name === ".git" || name === ".tsbuildinfo" || name === ".DS_Store" || name.startsWith(".tmp-");

/** A file's hash and the stat it was read under, as git's index keeps them. */
type Known = [stat: string, hash: string];
/** A file written this shortly before it was read may be written again under the same stat. */
const RACY_MS = 2_000;

/** Reads the state of inputs under one checkout; each is read once, so many checks share the work. */
export class Checkout {
  readonly root: string;
  readonly #modules: string;
  readonly #states = new Map<string, string>();
  readonly #texts = new Map<string, string[]>();
  readonly #edited = new Map<string, boolean>();
  /** Where hashes are kept between runs: reading every input again (436 MB with the programs) was most of a run with nothing to do. */
  readonly #index: string | undefined;
  readonly #known = new Map<string, Known>();
  readonly #used = new Map<string, Known>();
  /** The files read here that were written since a run of this checkout last hashed them; all of them in a new one. */
  readonly edited: string[] = [];

  constructor(root: string, cacheDir?: string) {
    this.root = realpathSync(root);
    this.#index = cacheDir === undefined ? undefined : join(cacheDir, "hashes", `${sha(this.root)}.json`);
    try {
      if (this.#index !== undefined) this.#known = new Map(JSON.parse(readFileSync(this.#index, "utf8")) as [string, Known][]);
    } catch {
      // none kept yet: every file is read
    }
    let modules = join(this.root, "node_modules");
    try {
      modules = realpathSync(modules); // a thread's worktree links to the running release's
    } catch {
      // nothing installed
    }
    this.#modules = modules;
  }

  /** path as kept with a pass; undefined for a file outside the checkout, which no change to it can touch. */
  portable(kind: InputKind, path: string): string | undefined {
    const inside = (dir: string) => path === dir || path.startsWith(`${dir}/`);
    if (inside(this.#modules)) return join("node_modules", relative(this.#modules, path));
    if (inside(this.root)) return relative(this.root, path).split("/").some((part) => part === ".git" || part.startsWith(".tmp-")) ? undefined : relative(this.root, path) || ".";
    return kind === "program" ? path : undefined;
  }

  state(kind: InputKind, path: string): string {
    const key = `${kind} ${path}`;
    let state = this.#states.get(key);
    if (state === undefined) this.#states.set(key, (state = this.#read(kind, path)));
    return state;
  }

  /** The newest change among the inputs' files, so a file edited while its check ran is noticed. */
  changedAfter(inputs: readonly Input[], time: number): boolean {
    const edited = (path: string) => {
      try {
        const s = statSync(join(this.root, path));
        return s.isFile() && s.mtimeMs >= time;
      } catch {
        return false;
      }
    };
    return inputs.some(([kind, path]) => {
      if (kind === "file") return edited(path);
      if (kind !== "tree" && kind !== "src" && kind !== "closure") return false;
      // Many checks name the same ones.
      let found = this.#edited.get(`${kind} ${path} ${time}`);
      if (found === undefined) this.#edited.set(`${kind} ${path} ${time}`, (found = (kind === "closure" ? this.#closure(path) : this.#under(kind === "tree" ? "." : "src")).some(edited)));
      return found;
    });
  }

  #read(kind: InputKind, path: string): string {
    const at = path.startsWith("/") ? path : join(this.root, path);
    try {
      switch (kind) {
        case "file": {
          return this.#hash(at);
        }
        case "list": return sha(readdirSync(at).filter((n) => !skipped(n)).sort().join("\n"));
        case "program": {
          const s = statSync(at);
          return path.startsWith("/") ? `${s.size} ${s.mtimeMs}` : `${s.size}`; // a dependency's folder carries its version
        }
        case "tree": return this.#all(this.#under("."));
        case "src": return sha(`${this.#all(this.#under("src"))} ${this.state("file", "pnpm-lock.yaml")}`);
        case "closure": return this.#all(this.#closure(path));
      }
    } catch {
      return "missing";
    }
  }

  #hash(at: string): string {
    const s = statSync(at);
    if (s.isDirectory()) return "folder";
    // The change time too: a program can set the other one back, not this.
    const stat = `${s.ino} ${s.size} ${s.mtimeMs} ${s.ctimeMs}`;
    const known = this.#known.get(at);
    if (known?.[0] !== stat) this.edited.push(at);
    const entry: Known = known?.[0] === stat ? known : [stat, sha(readFileSync(at))];
    if (Date.now() - s.ctimeMs > RACY_MS) this.#used.set(at, entry);
    return entry[1];
  }

  /** Keeps the hashes this run used for the next one. */
  save(): void {
    if (this.#index === undefined) return;
    mkdirSync(dirname(this.#index), { recursive: true });
    writeFileSync(`${this.#index}.${process.pid}`, JSON.stringify([...this.#used]));
    renameSync(`${this.#index}.${process.pid}`, this.#index);
  }

  #all(files: string[]): string {
    return sha(files.map((path) => `${path} ${this.state("file", path)}`).sort().join("\n"));
  }

  /** Every file under a folder. */
  #under(dir: string): string[] {
    const files: string[] = [];
    const walk = (rel: string) => {
      for (const entry of readdirSync(join(this.root, rel), { withFileTypes: true })) {
        if (skipped(entry.name)) continue;
        const path = join(rel, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.isFile()) files.push(path);
      }
    };
    walk(dir);
    return files;
  }

  /** A module and all it imports. */
  #closure(entry: string): string[] {
    const seen = new Set([normalize(entry)]);
    for (const file of seen) for (const next of this.#imports(file)) seen.add(next);
    return [...seen];
  }

  #imports(file: string): string[] {
    let found = this.#texts.get(file);
    if (found === undefined) {
      let text = "";
      try {
        text = /\.tsx?$/.test(file) ? readFileSync(join(this.root, file), "utf8") : "";
      } catch {
        // missing: its state says so
      }
      found = [...text.matchAll(/(?:from\s+|import\s*\(?\s*|new URL\(\s*)["'](\.{1,2}\/[^"']+)["']/g)].map((m) => normalize(join(dirname(file), m[1] ?? "")));
      this.#texts.set(file, found);
    }
    return found;
  }
}

/** The inputs a trace names, in the state they are in now. */
export function inputsOf(checkout: Checkout, trace: string): Input[] {
  const inputs: Input[] = [];
  for (const line of trace.split("\n")) {
    if (line === "") continue;
    const [kind, raw] = JSON.parse(line) as [InputKind, string];
    const path = checkout.portable(kind, raw);
    if (path !== undefined) inputs.push([kind, path, checkout.state(kind, path)]);
  }
  return inputs;
}

/** A check that passed, and its trace. */
export type Good = { name: string; trace: string; ms: number };

/** The kept passes of the check files, under dir. */
export class Passes {
  readonly #dir: string;
  readonly #harness: string;
  readonly #now: () => number;

  /** harness: what every run depends on besides its inputs (harness() in check-process.ts). */
  constructor(dir: string, harness: string, now: () => number = Date.now) {
    this.#dir = dir;
    this.#harness = sha(harness);
    this.#now = now;
  }

  #entries(name: string): { file: string; time: number }[] {
    try {
      const dir = join(this.#dir, name);
      return readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => ({ file: join(dir, f), time: statSync(join(dir, f)).mtimeMs })).sort((a, b) => b.time - a.time);
    } catch {
      return []; // none kept yet, or another run just removed one
    }
  }

  /** A pass of this check file on the very inputs the checkout holds now. */
  find(name: string, checkout: Checkout): Pass | undefined {
    for (const { file } of this.#entries(name)) {
      try {
        const pass = JSON.parse(readFileSync(file, "utf8")) as Pass;
        if (pass.harness === this.#harness && this.#now() - pass.at < PASS_LIFE_MS && pass.inputs.every(([kind, path, state]) => checkout.state(kind, path) === state)) return pass;
      } catch {
        // unreadable or just replaced: as if not kept
      }
    }
    return undefined;
  }

  /** How long this check file took when it last passed; one never seen may take longest of all. */
  took(name: string): number {
    const last = this.#entries(name)[0];
    try {
      return last === undefined ? Infinity : (JSON.parse(readFileSync(last.file, "utf8")) as Pass).ms;
    } catch {
      return Infinity;
    }
  }

  /**
   * Keeps what passed in a run begun at started. after: made after all its checks ended, so it reads the files then: one edited
   * since the run began (a process keeps the text it loaded for the checks after) leaves it open which text passed, and that
   * pass is not kept.
   */
  keepRun(good: readonly Good[], after: Checkout, started: number): void {
    for (const { name, trace, ms } of good) {
      const inputs = inputsOf(after, trace);
      if (!after.changedAfter(inputs, started)) this.keep(name, inputs, ms);
    }
  }

  keep(name: string, inputs: Input[], ms: number): void {
    // Every check loads its own file; a trace without inputs is a trace that failed.
    if (!inputs.some(([kind, path]) => kind === "file" && path.endsWith(name))) return;
    const dir = join(this.#dir, name);
    mkdirSync(dir, { recursive: true });
    // The harness too: a thread with another version of it would replace the passes of all the others.
    const file = join(dir, `${sha(JSON.stringify([this.#harness, ...inputs.map((i) => i.join(" ")).sort()]))}.json`);
    writeFileSync(`${file}.${process.pid}`, JSON.stringify({ harness: this.#harness, at: this.#now(), ms, inputs } satisfies Pass));
    renameSync(`${file}.${process.pid}`, file);
    for (const old of this.#entries(name).slice(KEEP)) rmSync(old.file, { force: true });
  }
}
