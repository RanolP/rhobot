// Checks: leftovers (code-leftovers has when a task stops them). Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { stopLeftovers } from "../../src/code/leftovers.ts";
import { parsePs, type Proc } from "../../src/code/ps.ts";
import { RUN_ENV, SHELLS_ENV } from "../../src/code/task-marks.ts";
import { taskProcesses } from "../../src/code/task-processes.ts";
import { runCommand, type Runner } from "../../src/supervisor/releases.ts";
import { finish } from "../check-light.ts";
import { alive, taskShells } from "../check-shells.ts";

const { dir, shell, ours, clean } = taskShells("leftovers");
let passed = false;
try {
  await stopsItsOwn();
  whoseProcess();
  passed = true;
} finally {
  clean();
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
