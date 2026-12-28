// How one check file runs, and when that counts as passed. A kept pass holds only for the text of this file and the others
// of HARNESS. Which files run, in what order and how many at once is check-runner.ts: a change there leaves the passes good.
import { type ChildProcess, spawn } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CACHE_DIR } from "./check-cache.ts";
import type { Order, Report } from "./check-worker.ts";

export type Outcome = { name: string; code: number; ms: number; output: string };

/** The slowest file takes half a minute; one still alive after this holds a timer, socket or child open, and the gate with it. */
export const FILE_LIMIT_MS = 90_000;

/** How long a check file may take on its own. None has more: a check that got slower is made faster, or split. */
export const BUDGET_MS = 1_000;

/**
 * Every check file loads much of src and the SDKs; node keeps them compiled here, by content, for half the CPU of a short
 * check (0.58 s to 0.27 s, 2026-12). Node never clears it, so each week starts a folder and drops the others.
 */
export const COMPILED = `compiled-${Math.floor(Date.now() / (7 * 86_400_000))}`;

/** The git a check starts does not flush the drive for each object either (why: check-trace.ts); added after what the environment already sets. */
const SET = Number(process.env["GIT_CONFIG_COUNT"] ?? 0) || 0;
const GIT_UNSYNCED = { GIT_CONFIG_COUNT: String(SET + 1), [`GIT_CONFIG_KEY_${SET}`]: "core.fsync", [`GIT_CONFIG_VALUE_${SET}`]: "none" };

const TRACE = fileURLToPath(new URL("./check-trace.ts", import.meta.url));
const WORKER = fileURLToPath(new URL("./check-worker.ts", import.meta.url));
/** What decides how a check runs and what is kept of it, whatever it reads. They load nothing else of the checkout (checks/runner-harness.ts). */
export const HARNESS = ["check-trace.ts", "check-strip.ts", "check-cache.ts", "check-process.ts", "check-worker.ts"];
export const harness = (): string => [process.version, ...HARNESS.map((f) => readFileSync(new URL(`./${f}`, import.meta.url), "utf8"))].join("\n");

/**
 * The checks of the runner run the runner: once inside another, never deeper. Regression caught: a runner that started itself
 * again in each of its processes filled the machine with them until it had to be restarted.
 */
export const DEPTH = Number(process.env["RHOBOT_CHECK_DEPTH"] ?? 0) || 0;
export const DEEPEST = 1;

/**
 * How a traced check runs: away from the checkout, so a program started without a folder of its own is not taken to read all
 * of it. None of the flags this process was started with go along: under `node -e`, they hold its code, and node runs that instead of the file.
 */
const TRACED = ["--import", pathToFileURL(TRACE).href];
const environment = (trace: string, root: string) => ({
  cwd: tmpdir(),
  env: { ...process.env, RHOBOT_CHECK_DEPTH: String(DEPTH + 1), ...GIT_UNSYNCED, NODE_COMPILE_CACHE: join(CACHE_DIR, COMPILED), RHOBOT_CHECK_TRACE: trace, RHOBOT_CHECK_ROOT: root },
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
export class Worker {
  readonly #root: string;
  readonly #child: ChildProcess;
  #ended = false;

  constructor(root: string) {
    this.#root = root;
    this.#child = spawn(process.execPath, [...TRACED, WORKER], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      ...environment("/dev/null", root),
    });
    this.#child.once("exit", () => (this.#ended = true));
    this.#child.on("error", () => (this.#ended = true));
  }

  /** trace: where to write what the file reads. alone: it passed, but only on its own, and this is what went wrong before. */
  async check(dir: string, name: string, trace: string): Promise<Outcome & { alone?: string }> {
    const report = await this.#run({ file: join(dir, name), trace });
    if (report.passed) return { name, code: 0, ms: report.ms, output: "" };
    // Its own fault or that of what ran before it in the process: a run on its own tells.
    rmSync(trace, { force: true });
    const outcome = await runOne(dir, name, FILE_LIMIT_MS, { file: trace, root: this.#root });
    return outcome.code === 0 ? { ...outcome, alone: report.why ?? "" } : outcome;
  }

  #run(order: Order): Promise<Report> {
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
