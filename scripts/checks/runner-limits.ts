// Checks: how long a check file may take (scripts/check-runner.ts). Run alone: node scripts/checks/runner-limits.ts.
import assert from "node:assert/strict";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { finish, tmp, together } from "../check-light.ts";
import { runOne } from "../check-process.ts";
import { checkAll, crowding } from "../check-runner.ts";

let passed = false;
try {
  await together(leaking, slow);
  passed = true;
} finally {
  await finish(passed);
}

/** Regression caught: a check that passed but left a timer running held self_check and the deploy gate for hours. */
async function leaking(): Promise<void> {
  const dir = join(tmp, "leak");
  mkdirSync(dir);
  writeFileSync(join(dir, "leak.ts"), `console.log("asserted"); setTimeout(() => {}, 20_000);`);
  writeFileSync(join(dir, "fine.ts"), `console.log("asserted");`);
  // On a busy machine node may not have begun to run the file within the first limit.
  const stopped = async () => { const o = await runOne(dir, "leak.ts", 500); return o.output.includes("asserted") ? o : runOne(dir, "leak.ts", 5000); };
  const [leak, fine] = await Promise.all([stopped(), runOne(dir, "fine.ts")]);
  assert.ok(leak.code === 1 && leak.ms < 10_000 && /asserted[\s\S]*still running after (0\.5|5)s/.test(leak.output), JSON.stringify(leak));
  assert.equal(fine.code, 0, fine.output);
}

/**
 * Regression caught: the checks crept up to a hundred seconds and nothing said so. One over its time fails, is told every
 * time and is never kept; one that was slow once, on a busy machine, passes.
 */
async function slow(): Promise<void> {
  const only = (name: string, budget: number, text: string) => {
    const dir = join(tmp, name, "scripts/checks");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${name}.ts`), text);
    utimesSync(join(dir, `${name}.ts`), 1, 1); // a file written while the checks run leaves it open which text passed
    return () => checkAll(dir, join(tmp, name, ".tmp-cache"), budget);
  };
  await together(
    async () => {
      const run = only("always", 1, "await new Promise((r) => setTimeout(r, 20));");
      const first = await run();
      assert.equal(first.code, 1);
      assert.match(first.output, /^\ncheck: always\.ts failed[^]*too slow: \d+ ms on its own, 1 allowed/);
      assert.deepEqual((await run()).ran, ["always.ts"]);
    },
    async () => {
      const seen = join(tmp, "seen");
      const run = only("once", 250, `import { existsSync, writeFileSync } from "node:fs"; if (!existsSync(${JSON.stringify(seen)})) { writeFileSync(${JSON.stringify(seen)}, ""); await new Promise((r) => setTimeout(r, 250)); }`);
      const first = await run();
      assert.equal(first.code, 0, first.output);
      assert.deepEqual((await run()).ran, []);
    },
  );
  // Regression caught: eight files in eight processes counted as running alone, and three of them ran again one by one: 5.5 s for 1.4.
  assert.deepEqual([crowding(1, 8), crowding(8, 8), crowding(1, 1)], [1, 3, 1]);
}
