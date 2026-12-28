// Checks: leftovers (code-leftovers has when a task stops them). Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stopLeftovers, taskProcesses } from "../../src/code/leftovers.ts";
import { capMemory, parseTop } from "../../src/code/memory-cap.ts";
import { parsePs, type Proc } from "../../src/code/ps.ts";
import { RUN_ENV, SHELLS_ENV } from "../../src/code/task-marks.ts";
import { taskZdotdir } from "../../src/code/task-shell.ts";
import { runCommand, type Runner } from "../../src/supervisor/releases.ts";
import { finish } from "../check-light.ts";

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const dir = mkdtempSync(join(tmpdir(), "rhobot-leftovers-"));
const strays: number[] = [];
const ZDOTDIR = taskZdotdir(join(dir, "zdotdir"), "/nowhere"); // written once, before the shells that read it start together
/**
 * A shell command run as a code task's: zsh in its own process group, inside a sandbox, ended before this returns. Prints the
 * pids it leaves. It leaves only what ends by itself: a check killed halfway cleans up nothing, and two `yes` left that way
 * took half a core until somebody looked (a limit on their CPU time, ulimit -t, did not stop them).
 */
const shell = (command: string, env: Record<string, string>): Promise<number[]> =>
  new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/bin/zsh", "-c", command], { env: { PATH: "/usr/bin:/bin", ZDOTDIR, ...env }, stdio: ["ignore", "pipe", "inherit"], detached: true });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
    child.on("error", reject);
    child.on("close", () => { const pids = out.trim().split(/\s+/).map(Number); strays.push(...pids); resolve(pids); });
  });

/** Lists what the shells left and this process, instead of the hundreds of processes of the machine (0.1 s each time). */
const ours: Runner = (command, args, ...rest) => runCommand(command, args.flatMap((arg) => (arg === "-A" ? ["-p", [process.pid, ...strays].join(",")] : [arg])), ...rest);

let passed = false;
try {
  await Promise.all([stopsItsOwn(), staysUnderTheCap()]);
  whoseProcess();
  passed = true;
} finally {
  for (const pid of strays) if (pid > 0 && alive(pid)) process.kill(pid, "SIGKILL");
  rmSync(dir, { recursive: true, force: true });
  await finish(passed);
}

/**
 * Regression caught: a reviewer's `yes &` kept running on the user's machine after the review ended. ps hides the environment
 * of the system's programs (sleep here), so only the shell's note finds them; node made its own group, so only its environment does.
 */
async function stopsItsOwn(): Promise<void> {
  const since = Date.now() / 1000;
  const shellsFile = join(dir, "ct_a");
  const env = { [RUN_ENV]: "ct_a", [SHELLS_ENV]: shellsFile };
  const [[plain = 0, stubborn = 0], [node = 0], [other = 0]] = await Promise.all([
    shell("sleep 60 >/dev/null 2>&1 & echo $!; (trap '' TERM; exec sleep 60) >/dev/null 2>&1 & echo $!", env),
    shell(`'${process.execPath}' -e 'const c = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "ignore" }); c.unref(); console.log(c.pid)'`, { ...env, [SHELLS_ENV]: "" }),
    shell("sleep 60 >/dev/null 2>&1 & echo $!", { [RUN_ENV]: "ct_b", [SHELLS_ENV]: join(dir, "ct_b") }),
  ]);
  assert.deepEqual([plain, stubborn, node, other].map(alive), [true, true, true, true], "each is left running by its shell");
  // Found among all the processes of the machine; looked for again among ours only.
  let all = true;
  const run: Runner = (...asked) => { const runs = all ? runCommand : ours; all = false; return runs(...asked); };
  const stopped = await stopLeftovers({ run, id: "ct_a", shellsFile, since, graceMs: 100 });
  assert.deepEqual(stopped.sort(), ["node", "sleep", "sleep"]);
  assert.deepEqual([plain, stubborn, node, other].map(alive), [false, false, false, true], "another task's process stays");
  assert.equal(existsSync(shellsFile), false, "the notes go with the processes");
  assert.deepEqual(await stopLeftovers({ run: ours, id: "ct_a", shellsFile, since }), []);
}

/**
 * Regression caught: test runs of several tasks filled the user's memory, since nothing counted them together. Two tasks each
 * under the limit go over it together: the larger process is stopped, the smaller one and another task's stay.
 */
async function staysUnderTheCap(): Promise<void> {
  const since = Date.now() / 1000;
  const MB = 1024 ** 2;
  const hold = (id: string, mb: number) => shell(`'${process.execPath}' -e 'const b = Buffer.alloc(${mb} * 1048576, 1); setTimeout(() => b.length, 60000); console.log("ready")' > '${join(dir, id)}.out' 2>&1 & echo $!; until [ -s '${join(dir, id)}.out' ]; do sleep 0.05; done`, { [RUN_ENV]: id, [SHELLS_ENV]: join(dir, id) });
  const [[large = 0], [small = 0], [other = 0]] = await Promise.all([hold("ct_large", 200), hold("ct_small", 80), hold("ct_other", 240)]);
  const tasks = ["ct_large", "ct_small"].map((id) => ({ id, shellsFile: join(dir, id), since }));
  // Measured once and held against both limits: top takes most of a second.
  const said = new Map<string, ReturnType<Runner>>();
  const run: Runner = (command, ...rest) => { const got = said.get(command) ?? ours(command, ...rest); said.set(command, got); return got; };
  assert.equal(await capMemory({ run, tasks, limit: 2_000 * MB }), undefined, "under the limit nothing is stopped");
  assert.ok(alive(large));
  const stopped = await capMemory({ run, tasks, limit: 270 * MB });
  assert.deepEqual([stopped?.id, stopped?.pid], ["ct_large", large]);
  assert.ok((stopped?.bytes ?? 0) >= 200 * MB && (stopped?.total ?? 0) >= 280 * MB, "measured, not guessed");
  for (const end = Date.now() + 2_000; Date.now() < end && alive(large); ) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual([large, small, other].map(alive), [false, true, true]);
  assert.deepEqual([...parseTop("PID    MEM\n12   8192K+\n7*   1.5G-\n3 40M\nProcesses: 3 total\n")], [[12, 8192 * 1024], [7, 1.5 * 1024 ** 3], [3, 40 * MB]]);
}

/** Regression caught: a pid the task noted (or made up) that belongs to a program of the user's gets that program killed. */
function whoseProcess(): void {
  const proc = (pid: number, ppid: number, pgid: number, started: number, command = "x"): Proc => ({ pid, ppid, pgid, started, command });
  const procs = [
    proc(10, 1, 10, 100), // older than the task
    proc(20, 1, 20, 900), // the pid was given out again after the note
    proc(31, 1, 30, 600), proc(32, 31, 32, 650), // the noted shell is gone, its child and grandchild are not
    proc(41, 99, 40, 600), // a child of the host: the agent itself
    proc(50, 1, 50, 600, "node x RHOBOT_CODE_RUN=ct_ab"), // another task whose id starts the same
  ];
  assert.deepEqual(taskProcesses(procs, "ct_a", "10 500\n20 550\n30 590\n40 590\njunk\n", 500, 99).map((p) => p.pid), [31, 32]);
  assert.deepEqual(parsePs("  7  1  7 1-02:03:04 /bin/a b\n 8 1 8 00:05 c\n", 200_000).map((p) => [p.pid, p.started, p.command]), [[7, 200_000 - 93_784, "/bin/a b"], [8, 199_995, "c"]]);
}
