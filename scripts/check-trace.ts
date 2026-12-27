// Loaded before a check file (--import) by check-runner.ts: writes down what the check read, so the runner can tell later
// whether anything it depends on changed. One JSON line [kind, path] per first sight. Workers load this too (they inherit
// the flags).
//
// Seen here: modules resolved, files and folders read through node:fs, programs started. What a program reads by itself is
// not visible, so a program pointed at the repo (its cwd or an argument) counts as reading what it was pointed at.
//
// A process may run several checks, one after the other (check-worker.ts). The checkout's modules are then loaded anew for
// each, under a number of their own (x.ts?2), so no check sees what another left in them, and what they read is read, and
// written down, again. Dependencies are loaded once: a check that uses one also gets everything seen loading from it.
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { registerHooks,stripTypeScriptTypes, syncBuiltinESMExports } from "node:module";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** file: its content (or that it is missing); list: a folder's names; closure: a module and all it imports; tree: every file of the repo; src: every file under src; program: an executable. */
export type InputKind = "file" | "list" | "closure" | "tree" | "src" | "program";

const target = process.env["RHOBOT_CHECK_TRACE"];
const root = process.env["RHOBOT_CHECK_ROOT"];
/** Turns to another check: what is seen from now on goes to its file. */
export let turnTo: (file: string) => void = () => {};
if (target !== undefined && root !== undefined) trace(target, root);

function trace(target: string, root: string): void {
  let out = fs.openSync(target, "a");
  const write = fs.writeSync;
  const [exists, stat, read, open, close] = [fs.existsSync, fs.statSync, fs.readFileSync, fs.openSync, fs.closeSync];
  const [makeDir, writeFile, rename] = [fs.mkdirSync, fs.writeFileSync, fs.renameSync];
  const seen = new Set<string>();
  const note = (kind: InputKind, path: string) => {
    const line = `${JSON.stringify([kind, path])}\n`;
    if (seen.has(line)) return;
    seen.add(line);
    say(line);
  };
  // Written at once, so a thread that is terminated or a process that is killed leaves what it had seen. Only a process that
  // runs one check after the other writes when it turns from one: killed, it has not passed the check, and nobody asks.
  let held: string[] | undefined;
  const say = (line: string) => void (held === undefined ? write(out, line) : held.push(line));
  turnTo = (file) => {
    if (held !== undefined) write(out, held.join(""));
    held = [];
    close(out);
    out = open(file, "a");
    seen.clear();
    reached.clear();
  };
  /** A path given to node:fs, absolute; undefined for a file descriptor or handle. */
  const pathOf = (p: unknown): string | undefined => {
    if (p instanceof URL) return p.protocol === "file:" ? fileURLToPath(p) : undefined;
    if (Buffer.isBuffer(p)) return resolve(p.toString());
    return typeof p === "string" ? resolve(p) : undefined;
  };
  const within = (path: string) => path === root || path.startsWith(`${root}/`);
  const inDependency = (path: string) => path.includes("/node_modules/");
  /** What each module of a dependency loads, and the other files of dependencies read since the start: once, for all the checks after. */
  const loads = new Map<string, Set<string>>();
  const dependencyFiles = new Set<string>();
  /** The modules of dependencies this check has reached. */
  const reached = new Set<string>();
  const noteDependency = (path: string) => {
    if (reached.has(path)) return; // with all it loads
    if (reached.size === 0) for (const file of dependencyFiles) note("file", file);
    const more = new Set([path]);
    for (const file of more) {
      reached.add(file);
      note("file", file);
      for (const next of loads.get(file) ?? []) if (!reached.has(next)) more.add(next);
    }
  };
  const fsNote = (kind: InputKind) => (args: unknown[]) => {
    const path = pathOf(args[0]);
    if (path === undefined) return;
    note(kind, path);
    if (kind === "file" && inDependency(path) && !/\.[cm]?js$/.test(path)) dependencyFiles.add(path);
  };

  const rootUrl = `${pathToFileURL(root).href}/`;
  const ours = (url: string) => url.startsWith(rootUrl) && !url.includes("/node_modules/");
  const stripped = new Map<string, string>();
  /**
   * A module that names a file beside it: that file, as node would find it. Node also looks up links and the package's
   * settings on the way, for each of hundreds of modules; it still does for every other name, and to say what is missing.
   */
  const beside = new Set<string>();
  const besideOf = (specifier: string, context: { parentURL?: string | undefined; conditions: readonly string[] }) => {
    if (!/^\.\.?\/[^?#%]*\.(m?js|ts)$/.test(specifier) || !context.parentURL?.startsWith("file:") || !context.conditions.includes("import")) return undefined;
    const url = new URL(specifier, context.parentURL).href;
    if (!beside.has(url) && !exists(fileURLToPath(url))) return undefined;
    beside.add(url);
    return { url, shortCircuit: true };
  };
  registerHooks({
    resolve(specifier, context, next) {
      const found = besideOf(specifier, context) ?? next(specifier, context);
      if (!found.url.startsWith("file:")) return found;
      const path = fileURLToPath(found.url);
      if (!inDependency(path)) {
        note("file", path);
        // Under the number of the module that asks for it; a check in a process of its own has none.
        const number = /\?\d+$/.exec(context.parentURL ?? "")?.[0];
        return number === undefined || found.url.includes("?") || !ours(found.url) ? found : { ...found, url: found.url + number };
      }
      const parent = context.parentURL?.startsWith("file:") ? fileURLToPath(context.parentURL) : undefined;
      if (parent !== undefined && inDependency(parent)) (loads.get(parent) ?? loads.set(parent, new Set()).get(parent)!).add(path);
      noteDependency(path);
      return found;
    },
    // A module loaded under several numbers is stripped of its types once.
    load(url, context, next) {
      if (url.endsWith("/node_modules/esbuild/lib/main.js")) return { format: "commonjs", source: `${read(fileURLToPath(url), "utf8")}\n;globalThis[Symbol.for("rhobot.check-trace.bundler")](module);`, shortCircuit: true };
      if (!/\.ts\?\d+$/.test(url) || !ours(url)) return next(url, context);
      const path = fileURLToPath(url);
      let source = stripped.get(path);
      if (source === undefined) stripped.set(path, (source = strip(read(path, "utf8"))));
      return { format: "module", source, shortCircuit: true };
    },
  });
  /**
   * esbuild opens the sources it bundles in a process of its own, but says afterwards which: a build names those. Taken to
   * read all of src, the check that bundles the panel's app ran for every change to the rest.
   */
  let bundlerWatched = false;
  const BUNDLER = Symbol.for("rhobot.check-trace.bundler");
  Reflect.set(globalThis, BUNDLER, (module: { exports: typeof import("esbuild") }) => {
    bundlerWatched = true;
    const { build } = module.exports;
    module.exports = {
      ...module.exports,
      build: (async (options: import("esbuild").BuildOptions) => {
        try {
          const result = await build({ ...options, metafile: true });
          const from = options.absWorkingDir ?? process.cwd();
          for (const file of Object.keys(result.metafile.inputs)) if (!inDependency(resolve(from, file))) note("file", resolve(from, file));
          // The versions of the dependencies it bundled, and how it reads TypeScript.
          for (const file of ["pnpm-lock.yaml", "tsconfig.json"]) note("file", join(root, file));
          return result;
        } catch (error) {
          note("src", root);
          throw error;
        }
      }) as typeof build,
      ...Object.fromEntries((["buildSync", "context"] as const).map((name) => [name, () => { throw new Error(`esbuild's ${name} does not tell check-trace.ts what it reads; use build`); }])),
    };
  });
  /**
   * Stripped sources are kept by content beside what node compiled: node does that only for modules it loads itself, and
   * stripping was over half the CPU of a process's first check (0.26 of 0.47 s, 2026-12).
   */
  const kept = process.env["NODE_COMPILE_CACHE"] === undefined ? undefined : join(process.env["NODE_COMPILE_CACHE"], `stripped-${process.version}`);
  const strip = (text: string): string => {
    if (kept === undefined) return stripTypeScriptTypes(text);
    const file = join(kept, createHash("sha1").update(text).digest("hex"));
    try {
      return read(file, "utf8");
    } catch {
      // not stripped yet
    }
    const source = stripTypeScriptTypes(text);
    makeDir(kept, { recursive: true });
    writeFile(`${file}.${process.pid}`, source);
    rename(`${file}.${process.pid}`, file); // another process never reads half of it
    return source;
  };

  /** Replaces holder[name] by one that calls before first; its other properties (util.promisify's symbols too) stay. */
  const wrap = (holder: object, name: string, before: (args: unknown[]) => void) => {
    const original = Reflect.get(holder, name) as unknown;
    if (typeof original !== "function") return;
    const wrapped = function (this: unknown, ...args: unknown[]): unknown {
      before(args);
      return Reflect.apply(original, this, args);
    };
    for (const key of Reflect.ownKeys(original)) {
      const own = Object.getOwnPropertyDescriptor(original, key);
      // promisify(execFile) calls this one instead of the function itself.
      if (own && typeof own.value === "function" && typeof key === "symbol") own.value = ((inner: (...a: unknown[]) => unknown) => (...args: unknown[]) => (before(args), inner(...args)))(own.value as (...a: unknown[]) => unknown);
      if (own) Object.defineProperty(wrapped, key, own);
    }
    Reflect.set(holder, name, wrapped);
  };
  const contents = ["readFile", "open", "stat", "lstat", "access", "copyFile", "readlink"];
  for (const name of [...contents, ...contents.map((n) => `${n}Sync`), "exists", "existsSync", "createReadStream"]) wrap(fs, name, fsNote("file"));
  for (const name of contents) wrap(fs.promises, name, fsNote("file"));
  for (const name of ["readdir", "opendir", "readdirSync", "opendirSync"]) wrap(fs, name, fsNote("list"));
  for (const name of ["readdir", "opendir"]) wrap(fs.promises, name, fsNote("list"));
  // These walk folders on their own.
  const walks = (args: unknown[]) => {
    const path = pathOf(args[0]);
    if (path !== undefined && within(path)) note("tree", root);
  };
  for (const name of ["cp", "cpSync"]) wrap(fs, name, walks);
  wrap(fs.promises, "cp", walks);
  for (const holder of [fs, fs.promises]) for (const name of ["glob", "globSync"]) wrap(holder, name, () => note("tree", root));

  // No check outlives a power cut, and macOS flushes the whole drive for each sync, one process at a time: eight checks
  // writing journals side by side took 2.2 s for the 0.65 s one takes, most of that the flushes too (2026-12). Killed processes lose nothing
  // by this. That the journal does ask for it is checked in scripts/checks/durable.ts.
  for (const name of ["fsyncSync", "fdatasyncSync"]) Reflect.set(fs, name, () => undefined);

  const started = (args: unknown[], shell: boolean) => {
    const [command, second, third] = args;
    const given = Array.isArray(second) ? second.map(String) : [];
    const options = [second, third].find((o) => typeof o === "object" && o !== null && !Array.isArray(o)) as { cwd?: string | URL; env?: NodeJS.ProcessEnv } | undefined;
    const cwd = pathOf(options?.cwd) ?? process.cwd();
    if (within(cwd)) note("tree", root);
    const words = shell ? [String(command)] : [String(command), ...given];
    for (const word of words) {
      if (!word.includes(root)) continue;
      if (word.startsWith(`${root}/node_modules/`)) continue; // a program of the dependencies, noted below
      const isFile = within(word) && exists(word) && stat(word).isFile();
      if (!isFile) note("tree", root);
      else note(/\.tsx?$/.test(word) ? "closure" : "file", word);
    }
    if (shell) return;
    const name = String(command);
    const candidates = name.includes("/") ? [isAbsolute(name) ? name : resolve(cwd, name)] : (options?.env?.["PATH"] ?? process.env["PATH"] ?? "").split(delimiter).map((dir) => join(dir, name));
    const program = candidates.find((path) => exists(path));
    if (program !== undefined) note("program", program);
    // Started by its own module, it is asked instead.
    if (/\besbuild\b/.test(name) && !bundlerWatched) note("src", root);
  };
  for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "fork"]) wrap(childProcess, name, (args) => started(name === "fork" ? [process.execPath, [String(args[0]), ...(Array.isArray(args[1]) ? args[1] : [])], args[2]] : args, false));
  for (const name of ["exec", "execSync"]) wrap(childProcess, name, (args) => started(args, true));
  syncBuiltinESMExports();
}
