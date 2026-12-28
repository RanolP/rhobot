// Checks: the limit on the memory of all code tasks. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { capMemory, parseFootprint } from "../../src/code/memory-cap.ts";
import { RUN_ENV, SHELLS_ENV } from "../../src/code/task-marks.ts";
import type { Runner } from "../../src/supervisor/releases.ts";
import { finish } from "../check-light.ts";
import { alive, taskShells } from "../check-shells.ts";

const { dir, shell, ours, clean } = taskShells("memory-cap");
let passed = false;
try {
  // Regression caught: test runs of several tasks filled the user's memory, since nothing counted them together. Two tasks each
  // under the limit go over it together: the larger process is stopped, the smaller one and another task's stay.
  const since = Date.now() / 1000;
  const MB = 1024 ** 2;
  const hold = (id: string, mb: number) => shell(`'${process.execPath}' -e 'const b = Buffer.alloc(${mb} * 1048576, 1); setTimeout(() => b.length, 60000); console.log("ready")' > '${join(dir, id)}.out' 2>&1 & echo $!; until [ -s '${join(dir, id)}.out' ]; do sleep 0.02; done`, { [RUN_ENV]: id, [SHELLS_ENV]: join(dir, id) });
  const [[large = 0], [small = 0], [other = 0]] = await Promise.all([hold("ct_large", 200), hold("ct_small", 80), hold("ct_other", 240)]);
  const tasks = ["ct_large", "ct_small"].map((id) => ({ id, shellsFile: join(dir, id), since }));
  assert.equal(await capMemory({ run: ours, tasks, limit: 2_000 * MB }), undefined, "under the limit nothing is stopped");
  assert.ok(alive(large));
  const blind: Runner = async (command, ...rest) => (command.endsWith("ps") ? ours(command, ...rest) : { code: 1, output: "" });
  await assert.rejects(capMemory({ run: blind, tasks, limit: 0 }), /measured none of 2/, "what cannot be measured is said, not taken for nothing");
  const stopped = await capMemory({ run: ours, tasks, limit: 270 * MB });
  assert.deepEqual([stopped?.id, stopped?.pid], ["ct_large", large]);
  assert.ok((stopped?.bytes ?? 0) >= 200 * MB && (stopped?.total ?? 0) >= 280 * MB, "measured, not guessed");
  for (const end = Date.now() + 2_000; Date.now() < end && alive(large); ) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual([large, small, other].map(alive), [false, true, true]);
  // A process it could not read has no size, and does not get the next one's.
  assert.deepEqual([...parseFootprint("node [7]: 64-bit    Footprint: 1 B (16384 bytes per page)\n====\n\nx [y] [8]: 64-bit    Footprint: 2 B\n====\n\nAuxiliary data:\n    phys_footprint: 3 B\n    phys_footprint_peak: 4 B\n")], [[8, 3]]);
  passed = true;
} finally {
  clean();
  await finish(passed);
}
