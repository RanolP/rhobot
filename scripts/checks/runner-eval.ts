// Checks: the runner (scripts/check-runner.ts) never starts itself again. Run alone: node scripts/checks/runner-eval.ts.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { finish, tmp, together } from "../check-light.ts";

const RUNNER = new URL("../check-runner.ts", import.meta.url).href;

let passed = false;
try {
  await together(fromCode, tooDeep);
  passed = true;
} finally {
  await finish(passed);
}

/** A checkout with one check, and code that runs its checks. It counts its own runs, and only the first goes on: with the fault back, this check fails instead of filling the machine. */
function setup(name: string): { count: string; code: string } {
  const dir = join(tmp, name, "scripts/checks");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "one.ts"), "export {};");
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

async function tooDeep(): Promise<void> {
  const { count, code } = setup("deep");
  await assert.rejects(evaluate(code, "2"), /nothing was started/);
  assert.ok(existsSync(count));
}
