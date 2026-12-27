// Runs the check files under scripts/checks one process each, in parallel, so the deploy gate waits for the slowest file
// instead of the sum of all of them. fixture.ts is the shared setup every check file imports, not a check of its own.
//
// Given a base rev (the gate passes the running good version), only the files a change can reach run: a check file runs
// when it changed itself, or a src module it names (by import or a spelled-out src/….ts path) imports a changed src file,
// directly or through other src modules. Whatever the import graph cannot see (config, prompts, package.json, the runner,
// the fixture or a src module it uses, a non-.ts file, a check that reads the whole tree) runs every file, and so does an
// unknown or unreadable base.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join, normalize } from "node:path";

export const FIXTURE = "fixture.ts";

/**
 * Without its one-line type-only imports and re-exports: node erases them, so what they name cannot change how the file
 * runs (the typecheck stage, always whole, covers the types). Followed as edges, they tied nearly every file to every check.
 */
const running = (text: string) => text.replace(/^(?:import|export) type .*$/gm, "");

/** Repo-relative src modules a check file names: imports (static or dynamic) and spelled-out src/….ts paths. */
export function modulesNamed(text: string): Set<string> {
  return new Set([...running(text).matchAll(/\bsrc\/[\w./-]+?\.tsx?\b/g)].map((m) => normalize(m[0])));
}

/** A check that resolves the repo root (to read or scan the tree) can be reached by any file. */
export const readsWholeTree = (text: string) => text.includes('new URL("../..", import.meta.url)');

/** Every src module that reaches one of changed through relative imports (changed included). */
export function reaching(changed: readonly string[], graph: ReadonlyMap<string, readonly string[]>): Set<string> {
  const importers = new Map<string, string[]>();
  for (const [file, deps] of graph) for (const d of deps) importers.set(d, [...(importers.get(d) ?? []), file]);
  const seen = new Set<string>(changed);
  const todo = [...changed];
  for (let f = todo.pop(); f !== undefined; f = todo.pop()) {
    for (const i of importers.get(f) ?? []) {
      if (seen.has(i)) continue;
      seen.add(i);
      todo.push(i);
    }
  }
  return seen;
}

/** src's import graph: repo-relative .ts file -> the repo-relative files it runs (static or dynamic imports, relative specifiers). */
export function srcGraph(root: string): Map<string, string[]> {
  const graph = new Map<string, string[]>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const rel = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") walk(rel);
      } else if (/\.tsx?$/.test(entry.name)) {
        const text = running(readFileSync(join(root, rel), "utf8"));
        graph.set(rel, [...text.matchAll(/(?:from\s+|import\s*\(\s*)["'](\.{1,2}\/[^"']+)["']/g)].map((m) => normalize(join(dirname(rel), m[1] ?? ""))));
      }
    }
  };
  if (existsSync(join(root, "src"))) walk("src");
  return graph;
}

/**
 * Which check files (names under scripts/checks) to run for changed (repo-relative paths), with the reason; undefined
 * changed means every file. files maps each check file's name to its text, fixture included.
 */
export function selectChecks(files: ReadonlyMap<string, string>, changed: readonly string[] | undefined, graph: ReadonlyMap<string, readonly string[]>): { names: string[]; why: string } {
  const all = [...files.keys()].filter((n) => n !== FIXTURE).sort();
  if (changed === undefined) return { names: all, why: "no base to compare with" };
  if (changed.length === 0) return { names: all, why: "no changed files found" };
  const checkFile = (f: string) => /^scripts\/checks\/[^/]+\.ts$/.test(f) && f !== `scripts/checks/${FIXTURE}`;
  const outside = changed.filter((f) => !/^src\/.+\.tsx?$/.test(f) && !checkFile(f));
  if (outside.length > 0) return { names: all, why: `changed outside src: ${outside.slice(0, 3).join(", ")}${outside.length > 3 ? ", …" : ""}` };
  const affected = reaching(changed.filter((f) => f.startsWith("src/")), graph);
  const shared = [...modulesNamed(files.get(FIXTURE) ?? "")].find((m) => affected.has(m));
  if (shared !== undefined) return { names: all, why: `the shared fixture uses ${shared}` };
  const touchesSrc = affected.size > 0;
  const names = all.filter((name) => {
    const text = files.get(name) ?? "";
    return changed.includes(`scripts/checks/${name}`) || (touchesSrc && readsWholeTree(text)) || [...modulesNamed(text)].some((m) => affected.has(m));
  });
  return { names, why: `${changed.length} changed file(s) reach ${names.length}/${all.length} check files` };
}

/**
 * Files root's checkout changed since it left rev (committed, staged, unstaged or untracked); undefined when git cannot tell.
 * From the merge base: in a worktree behind rev, what others deployed meanwhile is not its change.
 */
export function changedSince(root: string, rev: string): string[] | undefined {
  try {
    const git = (args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\n").filter(Boolean);
    return [...new Set([...git(["diff", "--name-only", "--merge-base", rev]), ...git(["ls-files", "--others", "--exclude-standard"])])];
  } catch {
    return undefined;
  }
}

/**
 * Check files at once on a machine with cores: half of them. The gate runs the probe and typecheck beside the check, on a
 * host that also runs the live version; one process per core starved them all (a sandbox check hit its wall-clock limit,
 * the probe took 4x as long, a plugin watcher read a half-written file).
 */
export const checkConcurrency = (cores: number) => Math.max(1, Math.floor(cores / 2));

type Outcome ={ name: string; code: number; ms: number; output: string };

/** The slowest file takes well under half a minute; one still alive after this holds a timer, socket or child open, and the gate with it. */
const FILE_LIMIT_MS = 3 * 60_000;

export function runOne(dir: string, name: string, limitMs = FILE_LIMIT_MS): Promise<Outcome> {
  const started = Date.now();
  return new Promise((done) => {
    const resolve = (outcome: Outcome) => {
      clearTimeout(limit);
      done(outcome);
    };
    const limit = setTimeout(() => {
      child.kill("SIGKILL");
      // A child it leaves behind may hold the pipes: do not wait for close.
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ name, code: 1, ms: Date.now() - started, output: `${output}\nstill running after ${limitMs / 1000}s: its assertions hang, or it left a timer, socket or child process open` });
    }, limitMs);
    const child = spawn(process.execPath, [...process.execArgv, join(dir, name)], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (d: Buffer) => (output += d.toString()));
    child.stderr.on("data", (d: Buffer) => (output += d.toString()));
    child.on("close", (code, signal) => resolve({ name, code: code ?? (signal ? 1 : 0), ms: Date.now() - started, output }));
    child.on("error", (err) => resolve({ name, code: 1, ms: Date.now() - started, output: String(err) }));
  });
}

/** Runs the chosen check files of dir (scripts/checks) in parallel; 0 when all pass. */
export async function runChecks(dir: string, since: string | undefined): Promise<number> {
  const started = Date.now();
  const files = new Map(readdirSync(dir).filter((f) => f.endsWith(".ts")).map((f) => [f, readFileSync(join(dir, f), "utf8")] as const));
  const root = join(dir, "..", "..");
  const changed = since === undefined ? undefined : changedSince(root, since);
  const { names, why } = selectChecks(files, changed, changed === undefined ? new Map() : srcGraph(root));
  const queue = [...names];
  const outcomes: Outcome[] = [];
  const workers = Array.from({ length: Math.min(checkConcurrency(availableParallelism()), names.length) }, async () => {
    for (let name = queue.shift(); name !== undefined; name = queue.shift()) outcomes.push(await runOne(dir, name));
  });
  await Promise.all(workers);
  const failed = outcomes.filter((o) => o.code !== 0);
  for (const o of failed) console.error(`\ncheck: ${o.name} failed (exit ${o.code})\n${o.output.trimEnd()}`);
  const times = outcomes.sort((a, b) => b.ms - a.ms).map((o) => `${o.name.replace(/\.ts$/, "")} ${(o.ms / 1000).toFixed(1)}s`).join(", ");
  console.log(`check: ${names.length - failed.length}/${names.length} files passed in ${((Date.now() - started) / 1000).toFixed(1)}s (${why}${times ? `; ${times}` : ""})`);
  return failed.length > 0 ? 1 : 0;
}
