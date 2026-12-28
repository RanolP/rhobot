// Runs the check files in a few processes side by side, each taking one file after another (check-worker.ts); one that does
// not pass there runs again in a process of its own, and that run counts. Every file under scripts/checks is a check, and
// so is every src/**/*.check.ts: a folder with one is a package, which reads nothing of src but itself (its rules:
// checks/packages.ts). What checks share is beside this file (check-light.ts, check-git.ts, check-panel.ts).
//
// A file that already passed on exactly what it would read now does not run again: check-trace.ts writes down what a run
// reads, check-cache.ts keeps the passes. Nothing is guessed from imports or from which folder changed, and self_check, the
// deploy gate and other threads' worktrees share the passes. Only a pass is kept; a failure always runs again.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { availableParallelism, setPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker as Thread } from "node:worker_threads";
import { CACHE_DIR, Checkout, inputsOf, Passes } from "./check-cache.ts";
import { stripAhead } from "./check-strip.ts";
import type { Order, Report } from "./check-worker.ts";

/**
 * Check files at once on a machine with cores: all but two. The gate runs the probe and typecheck beside the check, on a
 * host that also runs the live version; one process per core at the same priority starved them all (a sandbox check hit its
 * wall-clock limit, the probe took 4x as long), so the checks also yield to whatever else wants a core (NICE).
 */
export const checkConcurrency = (cores: number) => Math.max(1, cores - 2);
const NICE = 5;

type Outcome = { name: string; code: number; ms: number; output: string };

/** The slowest file takes half a minute; one still alive after this holds a timer, socket or child open, and the gate with it. */
const FILE_LIMIT_MS = 90_000;

/** How long a check file may take on its own. None has more: a check that got slower is made faster, or split. */
const BUDGET_MS = 1_000;
/** Checks that ran with every process busy take two to three times as long, with fewer less; only a file past that is timed again on its own. */
const CROWD = 3;
/** How many times its budget a check may take before that, with so many of the processes at work. */
export const crowding = (working: number, processes: number) => 1 + ((CROWD - 1) * (working - 1)) / Math.max(1, processes - 1);

/** Works for a moment, and says which share of it the machine gave. */
const SPIN = `const at = performance.now(), before = process.threadCpuUsage();
  while (performance.now() - at < 60);
  const { user, system } = process.threadCpuUsage(before);
  require("node:worker_threads").parentPort.postMessage((user + system) / 1000 / (performance.now() - at));`;

/**
 * How many times slower than idle the machine is, at most 4: with one thread working per core, how long each waits for one.
 * Regression caught: timing the start of one node said 1.0 with 25 processes waiting, since a single short one finds a core
 * soon; a check of several processes does not, and was called too slow.
 */
async function slowness(): Promise<number> {
  const shares = await Promise.all(Array.from({ length: availableParallelism() }, () => new Promise<number>((resolve, reject) => new Thread(SPIN, { eval: true }).once("message", resolve).once("error", reject))));
  return Math.min(4, Math.max(1, shares.length / shares.reduce((a, b) => a + b)));
}

/**
 * Every check file loads much of src and the SDKs; node keeps them compiled here, by content, for half the CPU of a short
 * check (0.58 s to 0.27 s, 2026-12). Node never clears it, so each week starts a folder and drops the others.
 */
const COMPILED = `compiled-${Math.floor(Date.now() / (7 * 86_400_000))}`;

/** The git a check starts does not flush the drive for each object either (why: check-trace.ts); added after what the environment already sets. */
const SET = Number(process.env["GIT_CONFIG_COUNT"] ?? 0) || 0;
const GIT_UNSYNCED = { GIT_CONFIG_COUNT: String(SET + 1), [`GIT_CONFIG_KEY_${SET}`]: "core.fsync", [`GIT_CONFIG_VALUE_${SET}`]: "none" };

const TRACE = fileURLToPath(new URL("./check-trace.ts", import.meta.url));
const WORKER = fileURLToPath(new URL("./check-worker.ts", import.meta.url));
/** What decides how a check runs, whatever it reads. */
const HARNESS = ["./check-trace.ts", "./check-strip.ts", "./check-cache.ts", "./check-runner.ts", "./check-worker.ts"].map((f) => fileURLToPath(new URL(f, import.meta.url)));

/**
 * The checks of the runner run the runner: once inside another, never deeper. Regression caught: a runner that started itself
 * again in each of its processes filled the machine with them until it had to be restarted.
 */
const DEPTH = Number(process.env["RHOBOT_CHECK_DEPTH"] ?? 0) || 0;
const DEEPEST = 1;

/**
 * How a traced check runs: away from the checkout, so a program started without a folder of its own is not taken to read all
 * of it. None of the flags this process was started with go along: under `node -e`, they hold its code, and node runs that instead of the file.
 */
const TRACED = ["--import", pathToFileURL(TRACE).href];
const environment = (trace: string, root: string) => ({
  cwd: tmpdir(),
  env: { ...process.env, RHOBOT_CHECK_DEPTH: String(DEPTH + 1),...GIT_UNSYNCED, NODE_COMPILE_CACHE: join(CACHE_DIR, COMPILED), RHOBOT_CHECK_TRACE: trace, RHOBOT_CHECK_ROOT: root },
});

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
    const child = spawn(process.execPath, [...(trace === undefined ? [] : TRACED), join(dir, name)], {
      stdio: ["ignore", "pipe", "pipe"],
      ...(trace === undefined ? {} : environment(trace.file, trace.root)),
    });
    let output = "";
    child.stdout.on("data", (d: Buffer) => (output += d.toString()));
    child.stderr.on("data", (d: Buffer) => (output += d.toString()));
    child.on("close", (code, signal) => resolve({ name, code: code ?? (signal ? 1 : 0), ms: Date.now() - started, output }));
    child.on("error", (err) => resolve({ name, code: 1, ms: Date.now() - started, output: String(err) }));
  });
}

/** A check that takes this long among others is stopped there and tried on its own. */
const SHARED_LIMIT_MS = 15_000;

/** A process that runs check files one after the other (check-worker.ts). */
class Worker {
  readonly #child: ChildProcess;
  #ended = false;

  constructor(root: string) {
    this.#child = spawn(process.execPath, [...TRACED, WORKER], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      ...environment("/dev/null", root),
    });
    this.#child.once("exit", () => (this.#ended = true));
    this.#child.on("error", () => (this.#ended = true));
  }

  run(order: Order): Promise<Report> {
    const at = Date.now();
    return new Promise((resolve) => {
      const child = this.#child;
      const done = (report: Report) => {
        clearTimeout(limit);
        child.off("message", done).off("exit", ended);
        if (!report.clean) this.end();
        resolve(report);
      };
      const ended = (code: number | null, signal: string | null) => done({ passed: false, clean: false, ms: Date.now() - at, why: `the process ended: ${signal ?? code}` });
      const limit = setTimeout(() => done({ passed: false, clean: false, ms: Date.now() - at, why: `still running after ${SHARED_LIMIT_MS / 1000}s` }), SHARED_LIMIT_MS);
      child.on("message", done).on("exit", ended);
      if (this.#ended) ended(child.exitCode, child.signalCode);
      else child.send(order, (error) => error !== null && done({ passed: false, clean: false, ms: 0, why: String(error) }));
    });
  }

  get ended(): boolean {
    return this.#ended;
  }

  end(): void {
    this.#ended = true;
    this.#child.kill("SIGKILL");
  }

  /** Lets it write what node compiled for the next runs before it goes. */
  leave(): void {
    if (this.#child.connected) this.#child.disconnect();
    this.#child.unref();
  }
}

export type Run = { code: number; ran: string[]; output: string; summary: string };

/** The checks of the packages under src, by their path in the checkout; those of scripts/checks go by their name alone. */
export const packageChecks = (root: string): string[] => (existsSync(join(root, "src")) ? readdirSync(join(root, "src"), { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".check.ts")).map((f) => join("src", f)).sort() : []);
const folderOf = (name: string, root: string) => (name.includes("/") ? root : join(root, "scripts/checks"));

/**
 * All the check files of a checkout (dir: its scripts/checks), and those that have not passed yet on what they would read now (ran: checkAll runs these).
 * found: called at each of these, with the checkout's folder, while the others are still being looked at.
 */
export function toRun(dir: string, cacheDir = CACHE_DIR, found: (root: string) => void = () => {}): { names: string[]; passes: Passes; before: Checkout; ran: string[] } {
  const names = [...readdirSync(dir).filter((f) => f.endsWith(".ts")).sort(), ...packageChecks(join(dir, "..", ".."))];
  const passes = new Passes(cacheDir, [process.version, ...HARNESS.map((f) => readFileSync(f, "utf8"))].join("\n"));
  const before = new Checkout(join(dir, "..", ".."), cacheDir);
  const ran = names.filter((name) => {
    if (passes.find(name, before) !== undefined) return false;
    found(before.root);
    return true;
  });
  before.save();
  return { names, passes, before, ran };
}

/**
 * Runs the check files of dir (<checkout>/scripts/checks) that have not passed yet on what they would read now. budget: the
 * ms each may take; processes: how many run them, each taking the next file when it is done with one.
 */
export async function checkAll(dir: string, cacheDir = CACHE_DIR, budget = BUDGET_MS, processes = checkConcurrency(availableParallelism())): Promise<Run> {
  if (DEPTH > DEEPEST) throw new Error("the checks were started from inside a check of the runner's own checks; nothing was started");
  const started = Date.now();
  const root = join(dir, "..", "..");
  if (existsSync(CACHE_DIR)) for (const old of readdirSync(CACHE_DIR)) if (old.startsWith("compiled") && old !== COMPILED) rmSync(join(CACHE_DIR, old), { recursive: true, force: true });
  // A process takes 0.1 s to start, about as long as the rest of the looking: it starts at the first check it is needed for.
  const waiting: Worker[] = [];
  const { names, passes, before, ran } = toRun(dir, cacheDir, (at) => void (waiting.length < processes && waiting.push(new Worker(at))));
  stripAhead(ran.length > 0 ? before.edited : [], join(CACHE_DIR, COMPILED)); // before any of them asks for it
  // The longest begin first, so none of them is still running when the rest are done.
  const took = new Map(ran.map((name) => [name, passes.took(name)]));
  const queue = [...ran].sort((a, b) => (took.get(a) === took.get(b) ? 0 : took.get(b)! - took.get(a)!));
  const outcomes: Outcome[] = [];
  const traces = mkdtempSync(join(tmpdir(), "rhobot-trace-"));
  /** Passed on their own only. */
  const alone: string[] = [];
  const good: { name: string; trace: string; ms: number }[] = [];
  try {
    const workers = waiting.map(async (worker) => {
      for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
        const file = join(traces, name.replaceAll("/", "+"));
        if (worker.ended) worker = new Worker(before.root);
        const report = await worker.run({ file: join(folderOf(name, before.root), name), trace: file });
        let outcome: Outcome = { name, code: 0, ms: report.ms, output: "" };
        if (!report.passed) {
          // Its own fault or that of what ran before it in the process: a run on its own tells.
          rmSync(file, { force: true });
          outcome = await runOne(folderOf(name, root), name, FILE_LIMIT_MS, { file, root: before.root });
          if (outcome.code === 0) alone.push(`${name.replace(/\.ts$/, "")} (${report.why?.split("\n", 3).join(" ").slice(0, 300)})`);
        }
        outcomes.push(outcome);
        if (outcome.code === 0) good.push({ name, trace: readFileSync(file, "utf8"), ms: outcome.ms });
      }
      worker.leave();
    });
    await Promise.all(workers);
    // Too slow is a failure like any other, but a busy machine is not the check's fault: such a file runs again with no other
    // check beside it, up to three times more if that came close, and is measured against how slow the machine is then.
    const late = outcomes.filter((o) => o.code === 0 && o.ms > budget * crowding(workers.length, processes));
    for (const o of late) {
      let slow = 1;
      let allowed = budget;
      for (let tries = 0; tries < 4 && o.code === 0 && o.ms > allowed && (tries === 0 || o.ms < 1.5 * allowed); tries++) {
        slow = await slowness();
        allowed = budget * slow;
        if (o.ms <= allowed) break; // nothing but the machine
        const again = await runOne(folderOf(o.name, root), o.name, FILE_LIMIT_MS, { file: join(traces, "again"), root: before.root });
        Object.assign(o, { ...again, ms: Math.min(o.ms, again.ms) });
      }
      if (o.code === 0 && o.ms > allowed) Object.assign(o, { code: 1, output: `too slow: ${o.ms} ms on its own, ${budget} allowed (the machine is at ${slow.toFixed(1)}x its idle time). Make it faster or split it by subject.` });
    }
    // Read once, after all the runs: a file edited since they began (a process keeps the text it loaded for the checks after)
    // leaves it open which text passed, so that pass is not kept.
    const after = new Checkout(root, cacheDir);
    for (const { name, trace, ms } of good) {
      if (outcomes.some((o) => o.name === name && o.code !== 0)) continue; // found too slow since
      const inputs = inputsOf(after, trace);
      if (!after.changedAfter(inputs, started)) passes.keep(name, inputs, ms);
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
    summary: `check: ${names.length - failed.length}/${names.length} files passed in ${((Date.now() - started) / 1000).toFixed(1)}s (ran ${ran.length}${same > 0 ? `, ${same} read nothing that changed since they passed` : ""}${times ? `; ${times}` : ""}${alone.length > 0 ? `; passed only on their own: ${alone.join(", ")}` : ""})`,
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
