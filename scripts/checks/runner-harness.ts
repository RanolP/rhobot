// Checks: which of the runner's own files a kept pass depends on (HARNESS in scripts/check-process.ts). Run alone: node scripts/checks/runner-harness.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { finish } from "../check-light.ts";
import { HARNESS, harness } from "../check-process.ts";

const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

let passed = false;
try {
  // Regression caught: a change to the order or the number of the processes threw away every pass, and all the checks ran again.
  assert.ok(!HARNESS.includes("check-runner.ts") && !harness().includes(read("check-runner.ts")), "the passes hang on check-runner.ts");
  // The other way round, a file one of these loads would change how checks run while old passes stay.
  for (const file of HARNESS) {
    const text = read(file);
    assert.ok(harness().includes(text), `${file} changes no pass`);
    for (const [line, path = ""] of text.matchAll(/^(?:import|export)\s[^;]*?from\s*"(\.[^"]+)"|\b(?:import|new URL)\(\s*"\.[^"]+"/gm)) {
      const named = path || /"(\.[^"]+)"/.exec(line)![1]!;
      assert.ok(HARNESS.includes(named.replace("./", "")), `${file} loads ${named}, which is not in HARNESS: add it there, or do without it`);
    }
  }
  // Starting the processes that run a check is how a check runs.
  assert.doesNotMatch(read("check-runner.ts"), /node:child_process/, "check-runner.ts starts processes itself: do that in check-process.ts, which the passes depend on");
  passed = true;
} finally {
  await finish(passed);
}
