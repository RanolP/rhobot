// Checks: the runner (scripts/check-runner.ts) never starts itself again. Run alone: node scripts/checks/runner-eval.ts.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { finish, tmp, together, until } from "../check-light.ts";

const RUNNER = new URL("../check-runner.ts", import.meta.url).href;

let passed = false;
try {
  await together(fromCode, tooDeep, killed);
  passed = true;
} finally {
  await finish(passed);
}

/** A checkout with one check, and code that runs its checks. It counts its own runs, and only the first goes on: with the fault back, this check fails instead of filling the machine. */
function setup(name: string, check = "export {};"): { count: string; code: string } {
  const dir = join(tmp, name, "scripts/checks");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "one.ts"), check);
  utimesSync(join(dir, "one.ts"), 1, 1);
  const count = join(tmp, `${name}-count`);
  const code = `import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(count)}, "x");
if (readFileSync(${JSON.stringify(count)}, "utf8").length > 1) process.exit(1);
const { checkAll } = await import(${JSON.stringify(RUNNER)});
const run = await checkAll(${JSON.stringify(dir)}, ${JSON.stringify(join(tmp, name, ".tmp-cache"))}, 5000, 1);
console.log(JSON.stringify([run.code, run.ran]));`;
  return { count, code };
}

function evaluate(code: string, depth: string) {
  return promisify(execFile)(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, RHOBOT_CHECK_DEPTH: depth }, timeout: 20_000 });
}

/** Regression caught: started by `node -e`, the runner handed that code to its processes, each ran it instead of a check, and so started more, without end. */
async function fromCode(): Promise<void> {
  const { count, code } = setup("eval");
  const { stdout } = await evaluate(code, "0");
  assert.deepEqual(JSON.parse(stdout), [0, ["one.ts"]]);
  assert.equal(readFileSync(count, "utf8"), "x", "the code ran once, not again in the runner's processes");
}

/** Regression caught: a time limit killed the runner alone, and the processes it had started went on without it. This one ends by itself after 5 s. */
async function killed(): Promise<void> {
  const pidFile = join(tmp, "killed-pid");
  const { code } = setup("killed", `import { renameSync, writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(`${pidFile}.new`)}, String(process.pid)); renameSync(${JSON.stringify(`${pidFile}.new`)}, ${JSON.stringify(pidFile)}); await new Promise((r) => setTimeout(r, 5_000));`);
  const runner = spawn(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, RHOBOT_CHECK_DEPTH: "0" }, stdio: "ignore" });
  await until(() => existsSync(pidFile), "the check to begin");
  const pid = Number(readFileSync(pidFile, "utf8"));
  const at = Date.now();
  runner.kill("SIGKILL");
  await until(() => !alive(pid), "its process to end with it");
  assert.ok(Date.now() - at < 3_000, "it ended with the runner, not by itself");
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function tooDeep(): Promise<void> {
  const { count, code } = setup("deep");
  await assert.rejects(evaluate(code, "2"), /nothing was started/);
  assert.ok(existsSync(count));
}
