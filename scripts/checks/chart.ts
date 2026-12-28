// Checks: charts drawn from numbers alone. Run alone: node scripts/checks/chart.ts.
import assert from "node:assert/strict";
import { chartSvg, ticks } from "../../src/media/chart.ts";
import { finish } from "../check-light.ts";

let passed = false;
try {
  assert.deepEqual(ticks(54, 65), [52.5, 55, 57.5, 60, 62.5, 65]);
  assert.deepEqual(ticks(5, 5).length > 1, true);
  // A guest's words are escaped in the picture.
  const { svg } = chartSvg({ kind: "scatter", title: "<script>", series: [{ name: "a", points: [{ x: 1.4, y: 59, label: "low" }, { x: 11.5, y: 65, label: "max" }] }] });
  assert.ok(svg.includes("&lt;script&gt;") && !svg.includes("<script>") && svg.includes(">low<") && !svg.includes("NaN"));
  assert.throws(() => chartSvg({ kind: "scatter", title: "t", series: [{ name: "a", points: [{ x: "월", y: 1 }] }] }), /number/);
  for (const kind of ["bar", "line"] as const) assert.ok(!chartSvg({ kind, title: "t", series: [{ name: "a", points: [{ x: "월", y: 0 }] }] }).svg.includes("NaN"), kind);
  // A long line is a curve: a dot only where a point is labelled.
  const hourly = Array.from({ length: 150 }, (_, i) => ({ x: i - 150, y: i, ...(i === 149 ? { label: "end" } : {}) }));
  assert.equal(chartSvg({ kind: "line", title: "t", series: [{ name: "a", points: hourly }] }).svg.split("<circle").length - 1, 1);
  passed = true;
} finally {
  await finish(passed);
}
