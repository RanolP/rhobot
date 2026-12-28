import type { Proc } from "./ps.ts";
import { RUN_ENV } from "./task-marks.ts";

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
