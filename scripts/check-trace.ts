// Loaded before a check file (--import) by check-runner.ts: writes down what the check read, so the runner can tell later
// whether anything it depends on changed. One JSON line [kind, path] per first sight, written at once, so a killed process
// or a terminated worker thread leaves what it had seen. Workers load this too (they inherit the flags).
//
// Seen here: modules resolved, files and folders read through node:fs, programs started. What a program reads by itself is
// not visible, so a program pointed at the repo (its cwd or an argument) counts as reading what it was pointed at.
import childProcess from "node:child_process";
import fs from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** file: its content (or that it is missing); list: a folder's names; closure: a module and all it imports; tree: every file of the repo; src: every file under src; program: an executable. */
export type InputKind = "file" | "list" | "closure" | "tree" | "src" | "program";

const target = process.env["RHOBOT_CHECK_TRACE"];
const root = process.env["RHOBOT_CHECK_ROOT"];
if (target !== undefined && root !== undefined) trace(target, root);

function trace(target: string, root: string): void {
  const out = fs.openSync(target, "a");
  const write = fs.writeSync;
  const [exists, stat] = [fs.existsSync, fs.statSync];
  const seen = new Set<string>();
  const note = (kind: InputKind, path: string) => {
    const line = `${JSON.stringify([kind, path])}\n`;
    if (seen.has(line)) return;
    seen.add(line);
    write(out, line);
  };
  /** A path given to node:fs, absolute; undefined for a file descriptor or handle. */
  const pathOf = (p: unknown): string | undefined => {
    if (p instanceof URL) return p.protocol === "file:" ? fileURLToPath(p) : undefined;
    if (Buffer.isBuffer(p)) return resolve(p.toString());
    return typeof p === "string" ? resolve(p) : undefined;
  };
  const fsNote = (kind: InputKind) => (args: unknown[]) => {
    const path = pathOf(args[0]);
    if (path !== undefined) note(kind, path);
  };

  registerHooks({
    resolve(specifier, context, next) {
      const found = next(specifier, context);
      if (found.url.startsWith("file:")) note("file", fileURLToPath(found.url));
      return found;
    },
  });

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
  const within = (path: string) => path === root || path.startsWith(`${root}/`);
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
    // esbuild opens the sources it bundles itself.
    if (/\besbuild\b/.test(name)) note("src", root);
  };
  for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "fork"]) wrap(childProcess, name, (args) => started(name === "fork" ? [process.execPath, [String(args[0]), ...(Array.isArray(args[1]) ? args[1] : [])], args[2]] : args, false));
  for (const name of ["exec", "execSync"]) wrap(childProcess, name, (args) => started(args, true));
  syncBuiltinESMExports();
}
