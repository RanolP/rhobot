// Checks: leftovers. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePs, RUN_ENV, SHELLS_ENV, stopLeftovers, taskProcesses, type Proc } from "../../src/code/leftovers.ts";
import { CodeTasks, taskZdotdir } from "../../src/code/code-tasks.ts";
import { runCommand } from "../../src/supervisor/releases.ts";
import { finish } from "../check-light.ts";

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const dir = mkdtempSync(join(tmpdir(), "rhobot-leftovers-"));
const strays: number[] = [];
/** A shell command run as a code task's: zsh in its own process group, inside a sandbox, ended before this returns. Prints the pids it leaves. */
const shell = (command: string, env: Record<string, string>): Promise<number[]> =>
  new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/bin/zsh", "-c", command], { env: { PATH: "/usr/bin:/bin", ZDOTDIR: taskZdotdir(join(dir, "zdotdir"), "/nowhere"), ...env }, stdio: ["ignore", "pipe", "inherit"], detached: true });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
    child.on("error", reject);
    child.on("close", () => { const pids = out.trim().split(/\s+/).map(Number); strays.push(...pids); resolve(pids); });
  });

let passed = false;
try {
  // Regression caught: a reviewer's `yes &` kept running on the user's machine after the review ended. ps hides the environment
  // of yes and sleep, so only the shell's note finds them; node made its own group, so only its environment does.
  const since = Date.now() / 1000;
  const shellsFile = join(dir, "ct_a");
  const env = { [RUN_ENV]: "ct_a", [SHELLS_ENV]: shellsFile };
  const [yes = 0, stubborn = 0] = await shell("yes >/dev/null 2>&1 & echo $!; (trap '' TERM; exec sleep 60) >/dev/null 2>&1 & echo $!", env);
  const [node = 0] = await shell(`'${process.execPath}' -e 'const c = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "ignore" }); c.unref(); console.log(c.pid)'`, { ...env, [SHELLS_ENV]: "" });
  const [other = 0] = await shell("sleep 60 >/dev/null 2>&1 & echo $!", { [RUN_ENV]: "ct_b", [SHELLS_ENV]: join(dir, "ct_b") });
  assert.deepEqual([yes, stubborn, node, other].map(alive), [true, true, true, true], "each is left running by its shell");
  const stopped = await stopLeftovers({ run: runCommand, id: "ct_a", shellsFile, since, graceMs: 300 });
  assert.deepEqual(stopped.sort(), ["node", "sleep", "yes"]);
  assert.deepEqual([yes, stubborn, node, other].map(alive), [false, false, false, true], "another task's process stays");
  assert.equal(existsSync(shellsFile), false, "the notes go with the processes");
  assert.deepEqual(await stopLeftovers({ run: runCommand, id: "ct_a", shellsFile, since }), []);

  // Regression caught: a pid the task noted (or made up) that belongs to a program of the user's gets that program killed.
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

  // The task itself: what a run leaves is stopped before its code.done, also when the run fails.
  const git = async (args: string[], cwd: string) => { const r = await runCommand("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], cwd); assert.equal(r.code, 0, r.output); };
  await git(["init", "-q", "-b", "main", join(dir, "origin")], dir);
  await git(["commit", "-q", "--allow-empty", "-m", "init"], join(dir, "origin"));
  let left = 0;
  const done = new Promise<boolean>((resolve) => {
    const tasks = new CodeTasks({
      dir: join(dir, "code"), run: runCommand,
      clone: async (_repo, path) => { await git(["clone", "-q", join(dir, "origin"), path], dir); await git(["config", "commit.gpgsign", "false"], path); },
      coder: async ({ shellsFile: file, id }) => { [left = 0] = await shell("yes >/dev/null 2>&1 & echo $!", { [RUN_ENV]: id, [SHELLS_ENV]: file }); assert.ok(alive(left) && readFileSync(file, "utf8") !== ""); throw new Error("cut off"); },
      onDone: () => resolve(alive(left)),
    });
    void tasks.start("t1", { repo: "acme/web", title: "x", instructions: "y" });
  });
  assert.equal(await done, false, "nothing runs on by the time the task reports");
  assert.ok(left > 0);
  passed = true;
} finally {
  for (const pid of strays) if (pid > 0 && alive(pid)) process.kill(pid, "SIGKILL");
  rmSync(dir, { recursive: true, force: true });
  await finish(passed);
}
