import { existsSync, readFileSync, rmSync } from "node:fs";
import { basename } from "node:path";
import type { Runner } from "../supervisor/releases.ts";

/**
 * Processes a code task's shell commands left running (a command started with & and never stopped): nobody else stops them,
 * since every command has its own sandbox. A task's processes are known by two marks, because neither shows all of them:
 * - RUN_ENV in the environment. ps does not show the environment of the system's own programs (yes, sleep, zsh).
 * - The process group of a shell the task started. A child keeps its group after the shell ends, and each shell notes its
 *   pid and time in the file SHELLS_ENV names (taskZdotdir's .zshenv). A program that made its own group is missed here.
 * What those processes started belongs to the task too.
 */
export const RUN_ENV = "RHOBOT_CODE_RUN";
export const SHELLS_ENV = "RHOBOT_CODE_SHELLS";

/** For .zshenv: notes the shell's pid and the time. */
export const NOTE_SHELL = `if [[ -n $${SHELLS_ENV} ]]; then
  { zmodload zsh/datetime && print -r -- "$$ $EPOCHSECONDS" >>| "$${SHELLS_ENV}" } 2>/dev/null
fi
`;

/** started: epoch seconds, exact to about a second. */
export type Proc = { pid: number; ppid: number; pgid: number; started: number; command: string };

/** ps's etime, [[dd-]hh:]mm:ss, in seconds. */
function elapsed(etime: string): number {
  const [clock = "", days = "0"] = etime.split("-").reverse();
  return clock.split(":").reduce((sum, part) => sum * 60 + Number(part), 0) + Number(days) * 86_400;
}

export function parsePs(output: string, now: number): Proc[] {
  return output.split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d:-]+)\s+(.*)$/.exec(line);
    return m === null ? [] : [{ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), started: now - elapsed(m[4] ?? ""), command: m[5] ?? "" }];
  });
}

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
