// Runs the check files in a few processes side by side, each taking one file after another (check-worker.ts); one that does
// not pass there runs again in a process of its own, and that run counts. Every file under scripts/checks is a check, and
// so is every src/**/*.check.ts: a folder with one is a package, which reads nothing of src but itself (its rules:
// checks/packages.ts). What checks share is beside this file (check-light.ts, check-git.ts, check-panel.ts).
//
// A file that already passed on exactly what it would read now does not run again: check-trace.ts writes down what a run
// reads, check-cache.ts keeps the passes. Nothing is guessed from imports or from which folder changed, and self_check, the
// deploy gate and other threads' worktrees share the passes. Only a pass is kept; a failure always runs again. A pass does
// not depend on this file, only on how a check runs and what is kept of it: what changes that belongs in check-process.ts.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { availableParallelism, setPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { Worker as Thread } from "node:worker_threads";
import { CACHE_DIR, Checkout, Passes, type Good } from "./check-cache.ts";
import { BUDGET_MS, COMPILED, DEEPEST, DEPTH, FILE_LIMIT_MS, harness, runOne, Worker, type Outcome } from "./check-process.ts";
import { stripAhead } from "./check-strip.ts";

/**
 * Check files at once on a machine with cores: all but two. The gate runs the probe and typecheck beside the check, on a
 * host that also runs the live version; one process per core at the same priority starved them all (a sandbox check hit its
 * wall-clock limit, the probe took 4x as long), so the checks also yield to whatever else wants a core (NICE).
 */
export const checkConcurrency = (cores: number) => Math.max(1, cores - 2);
const NICE = 5;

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
  const passes = new Passes(cacheDir, harness());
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
  const good: Good[] = [];
  try {
    const workers = waiting.map(async (worker) => {
      for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
        const file = join(traces, name.replaceAll("/", "+"));
        if (worker.ended) worker = new Worker(before.root);
        const { alone: why, ...outcome } = await worker.check(folderOf(name, before.root), name, file);
        if (why !== undefined) alone.push(`${name.replace(/\.ts$/, "")} (${why.split("\n", 3).join(" ").slice(0, 300)})`);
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
    passes.keepRun(good.filter(({ name }) => !outcomes.some((o) => o.name === name && o.code !== 0)), new Checkout(root, cacheDir), started);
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
