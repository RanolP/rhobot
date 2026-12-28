import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import type { Runner } from "../supervisor/releases.ts";
import { parsePs } from "./ps.ts";
import { taskProcesses } from "./task-processes.ts";

/**
 * All running code tasks together may hold this much memory. macOS enforces no per-process limit (ulimit -v and -m are
 * ignored), so rhobot measures and stops the largest process when they go over: the user works on the same machine.
 */
export type CappedTask = { id: string; shellsFile: string; since: number };
export type Stopped = { id: string; pid: number; name: string; bytes: number; total: number };

/** pid → bytes from `footprint -f bytes`: the kernel's own count of a process (phys_footprint), the one top and Activity Monitor show. */
export function parseFootprint(output: string): Map<number, number> {
  return new Map([...output.matchAll(/^.* \[(\d+)\]: .*\n(?:(?!.* \[\d+\]: ).*\n)*?\s+phys_footprint: (\d+) B$/gm)].map((m) => [Number(m[1]), Number(m[2])]));
}

/** Measures once; over the limit, stops the largest process among the tasks' and returns it. Throws when the processes cannot be listed or measured. */
export async function capMemory(o: { run: Runner; tasks: readonly CappedTask[]; limit: number }): Promise<Stopped | undefined> {
  // -E adds the environment, secrets included: the output is only matched, never logged.
  const ps = await o.run("/bin/ps", ["-A", "-E", "-ww", "-o", "pid=,ppid=,pgid=,etime=,command="], "/", 64_000_000);
  if (ps.code !== 0) throw new Error(`ps exited ${ps.code}`);
  const procs = parsePs(ps.output, Date.now() / 1000);
  const held = new Map<number, Omit<Stopped, "total" | "bytes">>();
  for (const t of o.tasks) {
    for (const p of taskProcesses(procs, t.id, existsSync(t.shellsFile) ? readFileSync(t.shellsFile, "utf8") : "", t.since, process.pid)) {
      held.set(p.pid, { id: t.id, pid: p.pid, name: basename(p.command.split(" ")[0] ?? "") });
    }
  }
  if (held.size === 0) return undefined;
  // Not ps's rss, which leaves out what was compressed or swapped: most of a process once the machine is short of memory. Not
  // top, which measures every process of the machine: half a second of processor time, every few seconds while a task runs.
  const measured = await o.run("/usr/bin/footprint", ["--noCategories", "-f", "bytes", ...[...held.keys()].flatMap((pid) => ["-p", String(pid)])], "/", 2_000_000);
  const sizes = parseFootprint(measured.output);
  // One that ended meanwhile is not measured, which is no failure; nothing measured while one still runs is.
  if (sizes.size === 0 && [...held.keys()].some(running)) throw new Error(`footprint exited ${measured.code} and measured none of ${held.size} processes`);
  const all = [...held.values()].map((p) => ({ ...p, bytes: sizes.get(p.pid) ?? 0 }));
  const total = all.reduce((sum, p) => sum + p.bytes, 0);
  const largest = all.sort((a, b) => b.bytes - a.bytes)[0];
  if (total <= o.limit || largest === undefined) return undefined;
  try {
    process.kill(largest.pid, "SIGKILL"); // not SIGTERM: a process deep in garbage collection does not get to answer it
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
  return { ...largest, total };
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
