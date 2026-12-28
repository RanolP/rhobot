import { existsSync, readFileSync, rmSync } from "node:fs";
import { basename } from "node:path";
import type { Runner } from "../supervisor/releases.ts";
import { parsePs } from "./ps.ts";
import { taskProcesses } from "./task-processes.ts";

// What a code task's shell commands left running, found by the marks of task-marks.ts, and stopped.

/** How long a signal gets to work; the wait ends as soon as every process is gone. */
const GRACE_MS = 1_000;
const POLL_MS = 10;

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
};

/** Stops what the task left running, asking first (SIGTERM) and then not (SIGKILL). Returns the stopped programs' names; throws when the processes cannot be listed or some outlive it. */
export async function stopLeftovers(o: { run: Runner; id: string; shellsFile: string; since: number; graceMs?: number }): Promise<string[]> {
  const list = async () => {
    // -E adds the environment, secrets included: the output is only matched, never logged.
    const r = await o.run("/bin/ps", ["-A", "-E", "-ww", "-o", "pid=,ppid=,pgid=,etime=,command="], "/", 64_000_000);
    if (r.code !== 0) throw new Error(`ps exited ${r.code}`);
    return taskProcesses(parsePs(r.output, Date.now() / 1000), o.id, existsSync(o.shellsFile) ? readFileSync(o.shellsFile, "utf8") : "", o.since, process.pid);
  };
  const stopped = new Map<number, string>();
  let left = await list();
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    if (left.length === 0) break;
    for (const p of left) {
      stopped.set(p.pid, basename(p.command.split(" ")[0] ?? ""));
      try {
        process.kill(p.pid, signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    for (const end = Date.now() + (o.graceMs ?? GRACE_MS); Date.now() < end && left.some((p) => alive(p.pid)); ) await new Promise((r) => setTimeout(r, POLL_MS));
    left = await list(); // again: one may have started another while it was asked to stop
  }
  if (left.length > 0) throw new Error(`still running after SIGKILL: ${left.map((p) => p.pid).join(", ")}`);
  rmSync(o.shellsFile, { force: true });
  return [...stopped.values()];
}
