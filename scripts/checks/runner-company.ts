// Checks: several check files in one process (scripts/check-worker.ts). Run alone: node scripts/checks/runner-company.ts.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { finish, tmp, together } from "../check-light.ts";
import { checkAll, type Run } from "../check-runner.ts";

/** Fails unless everything is as in a fresh process, and leaves nothing so. */
const alike = `import { mock } from "node:test"; import { seen } from "../../src/state.ts";
  const was = [seen.count, process.env["LEFT"] ?? "", globalThis.fetch.name, process.cwd() === "/", setTimeout.name, Date.now() > 1e12];
  if (JSON.stringify(was) !== JSON.stringify([0, "", "fetch", false, "setTimeout", true])) throw new Error("not as in a fresh process: " + JSON.stringify(was));
  seen.count++; process.env["LEFT"] = "left"; globalThis.fetch = async function other() { return new Response(); }; process.chdir("/");
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 5 });`;

/** Runs these in this order, all in one process as long as it lasts. */
async function inOne(name: string, checks: string[]): Promise<Run> {
  const root = join(tmp, name);
  mkdirSync(join(root, "scripts/checks"), { recursive: true });
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src/state.ts"), "export const seen = { count: 0 };");
  checks.forEach((text, i) => writeFileSync(join(root, `scripts/checks/${i}.ts`), text));
  return checkAll(join(root, "scripts/checks"), join(root, ".tmp-cache"), 5000, 1);
}

let passed = false;
try {
  await together(
    async () => {
      const run = await inOne("fresh", [alike, alike, alike]);
      assert.equal(run.code, 0, run.output);
      assert.ok(!run.summary.includes("only on their own"), run.summary);
    },
    // One that leaves something open, or ends the process, is judged on its own, and those after it run all the same. In
    // company (a number after its url) this one never closes: a close after some time raced with how long the process waits.
    async () => {
      const run = await inOne("open", [`import { createServer } from "node:net"; const s = createServer(); s.listen(0, () => import.meta.url.includes("?") || s.close());`, alike]);
      assert.equal(run.code, 0, run.output);
      assert.match(run.summary, /passed only on their own: 0 \(still open: .*TCPServerWrap.*\)\)$/);
    },
    async () => {
      const run = await inOne("ends", ["process.exit(0);", alike]);
      assert.equal(run.code, 0, run.output);
      assert.match(run.summary, /passed only on their own: 0 \(the process ended: 0\)\)$/);
    },
    // A failure after its last line is one too, and none of the next check's.
    async () => {
      const run = await inOne("late", [`setTimeout(() => { throw new Error("late"); }, 1);`, alike]);
      assert.deepEqual([...run.output.matchAll(/^check: (\S+) failed/gm)].map((m) => m[1]), ["0.ts"], run.output);
      assert.match(run.output, /Error: late/);
      assert.ok(!run.summary.includes("only on their own"), run.summary);
    },
    async () => {
      const run = await inOne("code", ["process.exitCode = 3;", alike]);
      assert.deepEqual([...run.output.matchAll(/^check: (\S+) failed \(exit (\d+)/gm)].map((m) => m[2]), ["3"], run.output);
      assert.ok(!run.summary.includes("only on their own"), `the next one got a new process: ${run.summary}`);
    },
  );
  passed = true;
} finally {
  await finish(passed);
}
