import type { Runner } from "./run.ts";

/**
 * Keeps whatever rhobot starts (checks, code tasks, dev servers, agents, media tools) from filling the user's machine with
 * processes. 2026-12-28: one that started itself again did, twice, and the machine had to be restarted; nothing counted.
 * The supervisor watches, since it is no part of what runs away. Two walls, as neither is enough alone:
 * - The running rhobot and all it starts inherit a limit from the system (underLimit), however fast they come.
 * - Every few seconds the processes under the supervisor are counted; a branch of them past MOST is frozen, then killed.
 */

/** Processes in one branch: a full run of the checks has a few dozen, a browser about twenty. */
const MOST = 300;
const POLL_MS = 5_000;
/** The user's account has about five hundred in use; the system's own limit is 4000, and it crawled at 1900. */
const ACCOUNT_LIMIT = 1_500;
/** With an account that already has many, this many more. */
const SPARE = 800;

export type Row = { pid: number; ppid: number; pgid: number; uid: number; command: string };
export type Runaway = { count: number; root: string; commonest: string; times: number };

export async function listProcesses(run: Runner): Promise<Row[]> {
  const r = await run("/bin/ps", ["-A", "-ww", "-o", "pid=,ppid=,pgid=,uid=,command="], "/", 64_000_000);
  if (r.code !== 0) throw new Error(`ps exited ${r.code}`);
  return r.output.split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    return m === null ? [] : [{ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), uid: Number(m[4]), command: m[5] ?? "" }];
  });
}

/** A command that runs the given one with a limit on the processes of the account, for all it starts; same pid, same open files. */
export const underLimit = (limit: number, command: string, args: readonly string[]): [string, string[]] => ["/bin/sh", ["-c", 'ulimit -u "$1"; shift; exec "$@"', "limit", String(limit), command, ...args]];

export const accountLimit = (rows: readonly Row[], uid: number): number => Math.max(ACCOUNT_LIMIT, rows.filter((p) => p.uid === uid).length + SPARE);

/** pids and everything started from them. */
function withDescendants(rows: readonly Row[], pids: Iterable<number>): Set<number> {
  const children = new Map<number, number[]>();
  for (const { pid, ppid } of rows) {
    const siblings = children.get(ppid);
    if (siblings === undefined) children.set(ppid, [pid]);
    else siblings.push(pid);
  }
  const found = new Set(pids);
  for (const pid of found) for (const child of children.get(pid) ?? []) found.add(child);
  return found;
}

/** Every process pid was started from, up to the first. */
function ancestors(rows: readonly Row[], pid: number): Set<number> {
  const parents = new Map(rows.map((p) => [p.pid, p.ppid]));
  const above = new Set<number>();
  for (let next = parents.get(pid); next !== undefined && !above.has(next); next = parents.get(next)) above.add(next);
  return above;
}

/**
 * The processes that belong to rhobot now: what started from the supervisor (core), those that did at the last look (seen)
 * and lost their parent since, and orphans in a group of theirs. Nothing above the core is among them, however far up.
 */
export function rhobots(rows: readonly Row[], core: number, seen: ReadonlySet<number>): Set<number> {
  const above = ancestors(rows, core);
  const mine = withDescendants(rows, [core, ...rows.filter((p) => seen.has(p.pid)).map((p) => p.pid)]);
  const groups = new Set(rows.filter((p) => mine.has(p.pid)).map((p) => p.pgid));
  return withDescendants(rows, [...mine, ...rows.filter((p) => p.ppid === 1 && !above.has(p.pid) && groups.has(p.pgid)).map((p) => p.pid)]);
}

/**
 * The branch with more than most processes, from the process that began it; undefined when none has. A branch starts below one
 * of rhobot's own (own: the supervisor and the versions it runs), or is what one group left without a parent.
 */
export function runaway(rows: readonly Row[], mine: ReadonlySet<number>, own: ReadonlySet<number>, most = MOST): Set<number> | undefined {
  const branches = new Map<string, number[]>();
  for (const p of rows) {
    if (!mine.has(p.pid) || own.has(p.pid)) continue;
    const key = own.has(p.ppid) ? `pid ${p.pid}` : mine.has(p.ppid) ? undefined : `group ${p.pgid}`;
    if (key !== undefined) branches.set(key, [...(branches.get(key) ?? []), p.pid]);
  }
  const largest = [...branches.values()].map((roots) => ({ roots, all: withDescendants(rows, roots) })).sort((a, b) => b.all.size - a.all.size)[0];
  if (largest === undefined || largest.all.size <= most) return undefined;
  // Down to where it spreads: the agent or the shell above it did nothing wrong, and hears that its command was killed.
  let { roots, all } = largest;
  for (;;) {
    const below = rows.filter((p) => roots.includes(p.ppid)).map((p) => ({ pid: p.pid, all: withDescendants(rows, [p.pid]) })).find((b) => b.all.size > most && b.all.size >= 0.8 * all.size);
    if (below === undefined) return all;
    roots = [below.pid];
    all = below.all;
  }
}

function signal(pid: number, name: "SIGSTOP" | "SIGKILL"): void {
  try {
    process.kill(pid, name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

/**
 * Frozen first, until a look finds no new one: a process killed while the rest run is replaced, and its children lose their parent.
 * Refuses, before any signal, a set that holds this process or one above it: frozen itself, it could never kill or free the rest.
 */
export async function killAll(run: Runner, rows: readonly Row[], pids: ReadonlySet<number>): Promise<number> {
  const held = [process.pid, ...ancestors(rows, process.pid)].filter((pid) => pids.has(pid));
  if (held.length > 0) throw new Error(`${pids.size} processes not killed: the watcher itself is among or below them (${held.join(", ")})`);
  let all = new Set(pids);
  let fresh = [...all];
  try {
    for (let looks = 0; fresh.length > 0 && looks < 20; looks++) {
      for (const pid of fresh) signal(pid, "SIGSTOP");
      const next = withDescendants(await listProcesses(run), all);
      fresh = [...next].filter((pid) => !all.has(pid));
      all = next;
    }
  } finally {
    for (const pid of all) signal(pid, "SIGKILL"); // also when the look failed: none stays frozen
  }
  return all.size;
}

/** Watches until stopped. own: the pids of the supervisor's own long-running children, which are never killed here. */
export function watchRunaways(o: { run: Runner; core: number; own: () => Iterable<number>; onKilled: (what: Runaway) => void; log: (message: string) => void; pollMs?: number; most?: number }): () => void {
  let stopped = false;
  let seen: ReadonlySet<number> = new Set();
  let times = 0;
  let failed = "";
  const look = async () => {
    const rows = await listProcesses(o.run);
    seen = rhobots(rows, o.core, seen);
    const found = runaway(rows, seen, new Set([o.core, ...o.own()]), o.most);
    if (found === undefined) return;
    const theirs = rows.filter((p) => found.has(p.pid));
    const counts = new Map<string, number>();
    for (const { command } of theirs) counts.set(command, (counts.get(command) ?? 0) + 1);
    const root = theirs.find((p) => !found.has(p.ppid))?.command ?? "";
    const commonest = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
    const count = await killAll(o.run, rows, found);
    o.onKilled({ count, root: root.slice(0, 300), commonest: commonest.slice(0, 300), times: ++times });
  };
  const loop = async () => {
    while (!stopped) {
      try {
        await look();
        failed = "";
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        if (why !== failed) o.log(`runaway: processes not counted: ${why}`);
        failed = why;
      }
      await new Promise((next) => setTimeout(next, o.pollMs ?? POLL_MS).unref());
    }
  };
  void loop();
  return () => void (stopped = true);
}
