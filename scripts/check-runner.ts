// Runs the check files under scripts/checks one process each, in parallel, so the deploy gate waits for the slowest file
// instead of the sum of all of them. Every file there is a check; what checks share is one folder up (check-light.ts, check-git.ts, check-panel.ts).
//
// A file that already passed on exactly what it would read now does not run again: check-trace.ts writes down what a run
// reads, check-cache.ts keeps the passes. Nothing is guessed from imports or from which folder changed, and self_check, the
// deploy gate and other threads' worktrees share the passes. Only a pass is kept; a failure always runs again.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { availableParallelism, setPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CACHE_DIR, Checkout, inputsOf, Passes } from "./check-cache.ts";

/**
 * Check files at once on a machine with cores: all but two. The gate runs the probe and typecheck beside the check, on a
 * host that also runs the live version; one process per core at the same priority starved them all (a sandbox check hit its
 * wall-clock limit, the probe took 4x as long), so the checks also yield to whatever else wants a core (NICE).
 */
export const checkConcurrency = (cores: number) => Math.max(1, cores - 2);
const NICE = 5;

type Outcome = { name: string; code: number; ms: number; output: string };

/** The slowest file takes well under half a minute; one still alive after this holds a timer, socket or child open, and the gate with it. */
const FILE_LIMIT_MS = 3 * 60_000;

/**
 * Every check file loads much of src and the SDKs; node keeps them compiled here, by content, for half the CPU of a short
 * check (0.58 s to 0.27 s, 2026-12). Node never clears it, so each week starts a folder and drops the others.
 */
const COMPILED = `compiled-${Math.floor(Date.now() / (7 * 86_400_000))}`;

/** The git a check starts does not flush the drive for each object either (why: check-trace.ts); added after what the environment already sets. */
const SET = Number(process.env["GIT_CONFIG_COUNT"] ?? 0) || 0;
const GIT_UNSYNCED = { GIT_CONFIG_COUNT: String(SET + 1), [`GIT_CONFIG_KEY_${SET}`]: "core.fsync", [`GIT_CONFIG_VALUE_${SET}`]: "none" };

const TRACE = fileURLToPath(new URL("./check-trace.ts", import.meta.url));
/** What decides how a check runs, whatever it reads. */
const HARNESS = ["./check-trace.ts", "./check-cache.ts", "./check-runner.ts"].map((f) => fileURLToPath(new URL(f, import.meta.url)));

/** trace: where to write what the file reads, and the checkout it belongs to. */
export function runOne(dir: string, name: string, limitMs = FILE_LIMIT_MS, trace?: { file: string; root: string }): Promise<Outcome> {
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
    const flags = trace === undefined ? process.execArgv : [...process.execArgv, "--import", pathToFileURL(TRACE).href];
    const child = spawn(process.execPath, [...flags, join(dir, name)], {
      stdio: ["ignore", "pipe", "pipe"],
      // Away from the checkout, so a program started without a folder of its own is not taken to read all of it.
      ...(trace === undefined ? {} : { cwd: tmpdir(), env: { ...process.env, ...GIT_UNSYNCED, NODE_COMPILE_CACHE: join(CACHE_DIR, COMPILED), RHOBOT_CHECK_TRACE: trace.file, RHOBOT_CHECK_ROOT: trace.root } }),
    });
    let output = "";
    child.stdout.on("data", (d: Buffer) => (output += d.toString()));
    child.stderr.on("data", (d: Buffer) => (output += d.toString()));
    child.on("close", (code, signal) => resolve({ name, code: code ?? (signal ? 1 : 0), ms: Date.now() - started, output }));
    child.on("error", (err) => resolve({ name, code: 1, ms: Date.now() - started, output: String(err) }));
  });
}

export type Run = { code: number; ran: string[]; output: string; summary: string };

/** Runs the check files of dir (<checkout>/scripts/checks) that have not passed yet on what they would read now. */
export async function checkAll(dir: string, cacheDir = CACHE_DIR): Promise<Run> {
  const started = Date.now();
  const names = readdirSync(dir).filter((f) => f.endsWith(".ts")).sort();
  const root = join(dir, "..", "..");
  const passes = new Passes(cacheDir, [process.version, ...HARNESS.map((f) => readFileSync(f, "utf8"))].join("\n"));
  const before = new Checkout(root, cacheDir);
  if (existsSync(CACHE_DIR)) for (const old of readdirSync(CACHE_DIR)) if (old.startsWith("compiled") && old !== COMPILED) rmSync(join(CACHE_DIR, old), { recursive: true, force: true });
  const ran = names.filter((name) => passes.find(name, before) === undefined);
  before.save();
  // The longest begin first, so none of them is still running when the rest are done.
  const took = new Map(ran.map((name) => [name, passes.took(name)]));
  const queue = [...ran].sort((a, b) => (took.get(a) === took.get(b) ? 0 : took.get(b)! - took.get(a)!));
  const outcomes: Outcome[] = [];
  const traces = mkdtempSync(join(tmpdir(), "rhobot-trace-"));
  const good: { name: string; trace: string; at: number; ms: number }[] = [];
  try {
    const workers = Array.from({ length: Math.min(checkConcurrency(availableParallelism()), queue.length) }, async () => {
      for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
        const at = Date.now();
        const file = join(traces, name);
        const outcome = await runOne(dir, name, FILE_LIMIT_MS, { file, root: before.root });
        outcomes.push(outcome);
        if (outcome.code === 0) good.push({ name, trace: readFileSync(file, "utf8"), at, ms: outcome.ms });
      }
    });
    await Promise.all(workers);
    // Read once, after all the runs: a file edited since a run began leaves it open which text passed, so that pass is not kept.
    const after = new Checkout(root, cacheDir);
    for (const { name, trace, at, ms } of good) {
      const inputs = inputsOf(after, trace);
      if (!after.changedAfter(inputs, at)) passes.keep(name, inputs, ms);
    }
  } finally {
    rmSync(traces, { recursive: true, force: true });
  }
  const failed = outcomes.filter((o) => o.code !== 0);
  // The slowest only: self_check shows the end of the output, and a line on every file pushed what failed out of it.
  const times = outcomes.sort((a, b) => b.ms - a.ms).slice(0, 20).map((o) => `${o.name.replace(/\.ts$/, "")} ${(o.ms / 1000).toFixed(1)}s`).join(", ");
  const same = names.length - ran.length;
  return {
    code: failed.length > 0 ? 1 : 0,
    ran,
    output: failed.map((o) => `\ncheck: ${o.name} failed (exit ${o.code})\n${o.output.trimEnd()}`).join("\n"),
    summary: `check: ${names.length - failed.length}/${names.length} files passed in ${((Date.now() - started) / 1000).toFixed(1)}s (ran ${ran.length}${same > 0 ? `, ${same} read nothing that changed since they passed` : ""}${times ? `; ${times}` : ""})`,
  };
}

/** Runs the checks and prints what failed and a closing line; the exit code. */
export async function runChecks(dir: string): Promise<number> {
  setPriority(NICE); // the check processes inherit it
  const run = await checkAll(dir);
  if (run.output !== "") console.error(run.output);
  console.log(run.summary);
  return run.code;
}
