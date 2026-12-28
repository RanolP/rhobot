// Checks: whatever rhobot starts cannot fill the machine with processes (src/supervisor/runaway.ts). Run alone: node scripts/checks/runaway.ts.
// Should the walls be missing, what runs here still ends by itself: at most 30 sleepers, for 5 s.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { runCommand, type Runner, type RunResult } from "../../src/supervisor/run.ts";
import { accountLimit, killAll, listProcesses, rhobots, runaway, underLimit, watchRunaways, type Row, type Runaway } from "../../src/supervisor/runaway.ts";
import { finish, until } from "../check-light.ts";

let passed = false;
try {
  whose();
  await killed(); // before the other, not beside it: it would kill those sleepers too
  await refused();
  passed = true;
} finally {
  await finish(passed);
}

/** Regression caught: a process that started itself again went on until the machine was restarted. Only what ran away is killed, wherever rhobot started it. */
function whose(): void {
  const row = (pid: number, ppid: number, pgid = 10): Row => ({ pid, ppid, pgid, uid: 501, command: "x" });
  const many = (from: number, count: number, ppid: number, pgid = 10) => Array.from({ length: count }, (_, i) => row(from + i, ppid, pgid));
  // 10 the launcher, 11 the core, 12 the running version, 20 an agent with a shell 21 whose command 22 spreads, 30 another
  // agent; 90 the user's, with more processes than any of them.
  const rows = [row(10, 1), row(11, 10), row(12, 11), row(20, 12), row(21, 20, 21), row(22, 21, 21), ...many(100, 9, 22, 21), row(30, 12), row(31, 30), row(90, 1, 90), ...many(900, 50, 90, 90)];
  const own = new Set([11, 12]);
  const mine = rhobots(rows, 11, new Set());
  assert.ok(![10, 90, 900].some((pid) => mine.has(pid)) && [11, 12, 22, 108, 31].every((pid) => mine.has(pid)));
  assert.deepEqual([...runaway(rows, mine, own, 5) ?? []].sort((a, b) => a - b), [22, ...many(100, 9, 0).map((p) => p.pid)], "from where it spreads: the agent and the shell above it stay");
  assert.equal(runaway(rows, mine, own, 20), undefined);
  // Regression caught: a check standing in for the core, deep under the real one in the same group, froze the running rhobot.
  const deep = rhobots(rows, 30, new Set());
  assert.deepEqual([...deep].sort((a, b) => a - b), [30, 31]);
  // Those whose parent has ended: known from the last look, or by their group.
  const orphans = [row(10, 1), row(11, 10), row(12, 11), ...many(200, 4, 1, 21), ...many(300, 4, 1, 21), row(90, 1, 90)];
  const left = rhobots(orphans, 11, new Set([200]));
  assert.ok(!left.has(10) && !left.has(90) && left.has(303));
  assert.equal(runaway(orphans, left, own, 5)?.size, 8);
  assert.equal(accountLimit(rows, 501), 1_500);
  assert.equal(accountLimit(many(1, 1_000, 1), 501), 1_800, "an account with many still gets some");
}

function alive(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

/** Starts sleepers, half of them in groups of their own, and says how many were refused. */
function sleepers(count: number): string {
  return `const { spawn } = require("node:child_process");
let refused = 0;
for (let i = 0; i < ${count}; i++) spawn("/bin/sleep", ["5"], { stdio: "ignore", detached: i % 2 === 0 }).on("error", () => refused++).unref();
setTimeout(() => { process.send?.({ refused }); console.log(refused); }, 50);
setTimeout(() => {}, 5000);`;
}

/** ps that shows this check and what it started, nothing else: whatever is wrong in the code under test, it cannot name a process of the running rhobot or the user. */
async function onlyOurs(...asked: Parameters<Runner>): Promise<RunResult> {
  const r = await runCommand(...asked);
  const lines = r.output.split("\n").map((line) => ({ line, pid: Number(line.trim().split(/\s+/)[0]), ppid: Number(line.trim().split(/\s+/)[1]) }));
  const ours = new Set([process.pid]);
  for (let size = 0; size < ours.size; ) {
    size = ours.size;
    for (const { pid, ppid } of lines) if (ours.has(ppid)) ours.add(pid);
  }
  return { ...r, output: lines.filter(({ pid }) => ours.has(pid)).map(({ line }) => line).join("\n") };
}

/** For real: this process stands for the supervisor. */
async function killed(): Promise<void> {
  // Regression caught: the watcher froze the processes it runs under, itself with them, and nobody was left to free them.
  const above = [{ pid: process.ppid, ppid: 1, pgid: 1, uid: 501, command: "x" }, { pid: process.pid, ppid: process.ppid, pgid: 1, uid: 501, command: "x" }];
  await assert.rejects(killAll(assert.fail, above, new Set([process.pid])), /not killed/);
  await assert.rejects(killAll(assert.fail, above.slice(1), new Set([process.ppid])), /not killed/);
  const told: Runaway[] = [];
  const quiet = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { stdio: "ignore" });
  const wild = spawn(process.execPath, ["-e", sleepers(12)], { stdio: "ignore" });
  const ended = new Promise<string | null>((resolve) => wild.on("exit", (_code, by) => resolve(by)));
  const stop = watchRunaways({ run: onlyOurs, core: process.pid, own: () => [], onKilled: (what) => told.push(what), log: assert.fail, pollMs: 50, most: 8 });
  try {
    await until(() => told.length > 0, "the runaway to be killed");
    assert.equal(await ended, "SIGKILL");
    assert.ok(told[0]!.count >= 9 && told[0]!.count <= 13, String(told[0]!.count));
    assert.equal(told[0]!.commonest, "/bin/sleep 5");
    assert.match(told[0]!.root, /-e const \{ spawn \}/);
    const mine = rhobots(await listProcesses(onlyOurs), process.pid, new Set());
    assert.ok(mine.has(quiet.pid!) && alive(quiet.pid!), "what behaves goes on");
  } finally {
    stop();
    quiet.kill("SIGKILL");
    wild.kill("SIGKILL");
  }
}

/** The system refuses more, for those that come faster than anything counts; and the line to a child started this way works. */
async function refused(): Promise<void> {
  const uid = process.getuid!();
  const now = (await listProcesses(runCommand)).filter((p) => p.uid === uid).length;
  const [command, args] = underLimit(now + 3, process.execPath, ["-e", sleepers(30)]);
  const child = spawn(command, args, { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  try {
    const said = await new Promise<{ refused: number }>((resolve, reject) => {
      child.on("message", (m) => resolve(m as { refused: number }));
      child.on("exit", (code, by) => reject(new Error(`ended (${code ?? by}) before it said anything`)));
    });
    assert.ok(said.refused > 0, "all thirty were let through");
  } finally {
    child.kill("SIGKILL");
  }
}
