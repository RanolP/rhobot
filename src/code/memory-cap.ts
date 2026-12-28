import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import type { Runner } from "../supervisor/releases.ts";
import { taskProcesses } from "./leftovers.ts";
import { parsePs } from "./ps.ts";

/**
 * All running code tasks together may hold this much memory. macOS enforces no per-process limit (ulimit -v and -m are
 * ignored), so rhobot measures and stops the largest process when they go over: the user works on the same machine.
 */
export type CappedTask = { id: string; shellsFile: string; since: number };
export type Stopped = { id: string; pid: number; name: string; bytes: number; total: number };

const UNIT = { B: 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3 } as const;

/** pid → bytes from `top -l 1 -stats pid,mem`. top and not ps: ps's rss leaves out what was compressed or swapped, which is most of a process once the machine is short of memory. */
export function parseTop(output: string): Map<number, number> {
  return new Map(output.split("\n").flatMap((line): [number, number][] => {
    const m = /^\s*(\d+)\*?\s+(\d+(?:\.\d+)?)([BKMG])[+-]?\s*$/.exec(line);
    return m === null ? [] : [[Number(m[1]), Number(m[2]) * UNIT[m[3] as keyof typeof UNIT]]];
  }));
}

/** Measures once; over the limit, stops the largest process among the tasks' and returns it. Throws when the processes cannot be listed. */
export async function capMemory(o: { run: Runner; tasks: readonly CappedTask[]; limit: number }): Promise<Stopped | undefined> {
  const [ps, top] = await Promise.all([
    // -E adds the environment, secrets included: the output is only matched, never logged.
    o.run("/bin/ps", ["-A", "-E", "-ww", "-o", "pid=,ppid=,pgid=,etime=,command="], "/", 64_000_000),
    o.run("/usr/bin/top", ["-l", "1", "-stats", "pid,mem"], "/", 2_000_000),
  ]);
  if (ps.code !== 0) throw new Error(`ps exited ${ps.code}`);
  const sizes = parseTop(top.output);
  if (top.code !== 0 || sizes.size === 0) throw new Error(`top exited ${top.code} and listed ${sizes.size} processes`);
  const procs = parsePs(ps.output, Date.now() / 1000);
  const held = new Map<number, Omit<Stopped, "total">>();
  for (const t of o.tasks) {
    for (const p of taskProcesses(procs, t.id, existsSync(t.shellsFile) ? readFileSync(t.shellsFile, "utf8") : "", t.since, process.pid)) {
      held.set(p.pid, { id: t.id, pid: p.pid, name: basename(p.command.split(" ")[0] ?? ""), bytes: sizes.get(p.pid) ?? 0 });
    }
  }
  const total = [...held.values()].reduce((sum, p) => sum + p.bytes, 0);
  const largest = [...held.values()].sort((a, b) => b.bytes - a.bytes)[0];
  if (total <= o.limit || largest === undefined) return undefined;
  try {
    process.kill(largest.pid, "SIGKILL"); // not SIGTERM: a process deep in garbage collection does not get to answer it
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
  return { ...largest, total };
}
