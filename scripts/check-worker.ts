// Runs check files one after the other in one process, for check-runner.ts: starting node and loading the dependencies took
// longer than most checks themselves. Each gets the checkout's modules anew (check-trace.ts), the environment and the globals
// as they were, and must leave nothing open. This process only says that a check passed. Anything else, a failure or a
// trace of itself left behind, and the runner runs the file again in a process of its own, and that run is what counts.
import { pathToFileURL } from "node:url";
import { turnTo } from "./check-trace.ts";

export type Order = { file: string; trace: string };
/** clean: the process is as it was, and may run another. */
export type Report = { passed: boolean; clean: boolean; ms: number; why?: string };

/** As long as a check run alone may take to end after its last line (LINGER_MS in check-light.ts). */
const LINGER_MS = 200;

const { setTimeout } = globalThis;
const cwd = process.cwd();
const environment = { ...process.env };
/** Only looking at one of these loads node's fetch, 15 ms of CPU in every process; a check that replaces one puts it back itself. */
const LAZY: readonly PropertyKey[] = ["FormData", "Headers", "Request", "Response", "MessageEvent", "CloseEvent", "WebSocket", "EventSource"];
const globals = new Map(Reflect.ownKeys(globalThis).filter((key) => !LAZY.includes(key)).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)!]));
process.on("message", (order: Order) => void run(order).then((report) => process.send?.(report)));
// The runner is done with it, or was killed: then nobody is left to stop a check that hangs. Leaving this way, node still writes what it compiled.
process.on("disconnect", () => process.exit());
/** What an idle worker holds open: the line to the runner. */
const idle = held().length;
let number = 0;

/** What keeps the process from ending; an event-loop histogram is listed too, but holds nothing. */
function held(): string[] {
  return process.getActiveResourcesInfo().filter((name) => name !== "IntervalHistogram");
}

async function run({ file, trace }: Order): Promise<Report> {
  const at = performance.now();
  turnTo(trace);
  process.env["RHOBOT_CHECK_TRACE"] = trace; // for the worker threads it starts
  let failure: string | undefined;
  try {
    await import(`${pathToFileURL(file).href}?${++number}`);
  } catch (error) {
    failure = error instanceof Error ? (error.stack ?? error.message) : String(error);
  }
  await restore();
  const end = performance.now() + LINGER_MS;
  while (held().length > idle && performance.now() < end) await new Promise((next) => setTimeout(next, 1));
  if (failure === undefined && held().length > idle) failure = `still open: ${held().join(", ")}`;
  if (failure === undefined && (process.exitCode ?? 0) !== 0) failure = `exit code ${process.exitCode}`;
  turnTo("/dev/null"); // its trace is whole now, for the runner to read
  return { passed: failure === undefined, clean: failure === undefined, ms: Math.round(performance.now() - at), ...(failure === undefined ? {} : { why: failure }) };
}

/** Puts back what a check changed for the whole process. What it added stays: a dependency loaded once may need it. */
async function restore(): Promise<void> {
  if (globalThis.setTimeout !== setTimeout) (await import("node:test")).mock.timers.reset();
  for (const [key, was] of globals) {
    const now = Object.getOwnPropertyDescriptor(globalThis, key);
    if (now === undefined || now.value !== was.value || now.get !== was.get) Object.defineProperty(globalThis, key, was);
  }
  for (const key of Object.keys(process.env)) if (!(key in environment)) delete process.env[key];
  for (const [key, value] of Object.entries(environment)) if (process.env[key] !== value) process.env[key] = value;
  if (process.cwd() !== cwd) process.chdir(cwd);
}
