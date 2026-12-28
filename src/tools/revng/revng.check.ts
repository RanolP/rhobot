// Checks: what the decompiler tools pass on (the decompiler: scripts/checks). Run alone: node src/tools/revng/revng.check.ts.
import assert from "node:assert/strict";
import { finish } from "../../../scripts/check-light.ts";
import { revngTools } from "./index.ts";

let passed = false;
try {
  const calls: unknown[] = [];
  const [run, file] = revngTools(async () => ({ runRevng: async (a) => { calls.push(a); return "C"; }, projectFileOp: (a) => { calls.push(a); return "text"; } }));
  assert.equal(await run!.run({ project: "p", args: ["quick"], plain: true }), "C");
  assert.equal(await file!.run({ project: "p", action: "replace", path: "revng.yml", old_text: "a", new_text: "" }), "text");
  await file!.run({ project: "p", action: "read", path: "out/a.txt", offset: 0, limit: 5, grep: "x" });
  assert.deepEqual(calls, [{ project: "p", args: ["quick"], plain: true }, { project: "p", action: "replace", path: "revng.yml", old_text: "a", new_text: "" }, { project: "p", action: "read", path: "out/a.txt", offset: 0, limit: 5, grep: "x" }]);
  passed = true;
} finally {
  await finish(passed);
}
