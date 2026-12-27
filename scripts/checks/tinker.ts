// Checks: the training rows read from dataset notes. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { finish } from "../check-light.ts";

let passed = false;
try {
    // Tinker training rows: jsonl fences of dataset notes, defaults for omitted fields, bad rows counted rather than dropped silently
    {
      const { rowsFromNotes } = await import("../../src/research/tinker-train.ts");
      const note = 'x\n```jsonl\n{"title":"a","label":3,"split":"test"}\n{"title":"b","label":1}\nnot json\n{"title":"c"}\n```\n```json\n{"title":"z","label":0}\n```';
      const { rows, skipped } = rowsFromNotes([note], { source: "teacher" });
      assert.deepEqual(rows.map((r) => [r.title, r.split, r.source]), [["a", "test", "teacher"], ["b", "train", "teacher"]]);
      assert.equal(skipped, 2);
    }
  passed = true;
} finally {
  await finish(passed);
}
