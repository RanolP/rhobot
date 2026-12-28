// Checks: code-leftovers (what a code task's run leaves is stopped before its code.done, also when the run fails; leftovers has how it is found among the machine's processes). Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { CodeTasks } from "../../src/code/code-tasks.ts";
import type { Runner } from "../../src/supervisor/releases.ts";
import { tmp, finish } from "../check-light.ts";
import { fakeClone, fakeGit } from "../check-git.ts";

let passed = false;
// Ours, though ps below says a shell that is gone started it.
const left = spawn("/bin/sleep", ["60"], { stdio: "ignore", detached: true });
let gone = false;
const ended = new Promise<void>((resolve) => left.once("exit", () => { gone = true; resolve(); }));
try {
  const pid = left.pid ?? 0;
  assert.ok(pid > 0);
  let ran = false;
  const run: Runner = (command, ...rest) => (command === "/bin/ps" ? Promise.resolve({ code: 0, output: ran && !gone ? `${pid} 1 ${pid} 00:00 /bin/sleep 60\n` : "" }) : fakeGit(command, ...rest));
  const stopped = await new Promise<boolean>((resolve, reject) => {
    const tasks = new CodeTasks({
      dir: join(tmp, "code"), run, clone: fakeClone,
      coder: async ({ shellsFile }) => { writeFileSync(shellsFile, `${pid} ${Math.floor(Date.now() / 1000)}\n`); ran = true; throw new Error("cut off"); },
      onDone: () => resolve(gone),
    });
    tasks.start("t1", { repo: "acme/web", title: "x", instructions: "y" }).catch(reject);
  });
  assert.ok(ran);
  assert.equal(stopped, true, "nothing runs on by the time the task reports");
  passed = true;
} finally {
  left.kill("SIGKILL");
  await ended;
  await finish(passed);
}
