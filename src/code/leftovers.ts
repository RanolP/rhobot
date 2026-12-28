import { existsSync, readFileSync, rmSync } from "node:fs";
import { basename } from "node:path";
import type { Runner } from "../supervisor/releases.ts";
import { parsePs, type Proc } from "./ps.ts";
import { RUN_ENV } from "./task-marks.ts";

// What a code task's shell commands left running, found by the marks of task-marks.ts, and stopped.

/** Clock error allowed between ps's whole seconds and the shell's own note. */
const SLACK_S = 2;

/**
 * The task's processes among procs. The pids in shells come from a file the task can write, and the system gives a pid out
 * again, so a noted group counts only when all of it started after the task did and its leader, if alive, is no younger than
 * the note. host: this process; its direct children (the running agent itself, which ends on its own) are left alone.
 */
export function taskProcesses(procs: readonly Proc[], run: string, shells: string, since: number, host: number): Proc[] {
  const groups = new Set<number>();
  for (const line of shells.split("\n")) {
    const m = /^(\d+) (\d+)$/.exec(line);
    if (m === null) continue;
    const pgid = Number(m[1]);
    const members = procs.filter((p) => p.pgid === pgid);
    const leader = members.find((p) => p.pid === pgid);
    if (members.every((p) => p.started >= since - SLACK_S) && (leader === undefined || leader.started <= Number(m[2]) + SLACK_S)) groups.add(pgid);
  }
  const mark = new RegExp(`(?:^| )${RUN_ENV}=${run}(?: |$)`);
  const own = (p: Proc) => p.pid === host || p.ppid === host;
  const found = new Map(procs.filter((p) => !own(p) && (groups.has(p.pgid) || mark.test(p.command))).map((p) => [p.pid, p]));
  for (let size = -1; size !== found.size; ) {
    size = found.size;
    for (const p of procs) if (!own(p) && found.has(p.ppid)) found.set(p.pid, p);
  }
  return [...found.values()];
}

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
