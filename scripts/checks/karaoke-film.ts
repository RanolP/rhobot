// Checks: a karaoke film at its real size and speed, for a tenth of a second (karaoke-video.ts and karaoke-backdrop.ts film whole songs, roughly). Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { openStudio } from "../../src/media/karaoke-film.ts";
import { FPS } from "../../src/media/karaoke-size.ts";
import { finish, tmp } from "../check-light.ts";
import { framesAt } from "../check-video.ts";

let passed = false;
try {
  // A blue screen, and under it on the sheet a white block and the same filled red: shown from the second frame on and filled over three.
  const block = (color: string, sweep = "") => `<div style="height:200px;background:#0000ff"><b${sweep} style="display:inline-block;margin-left:400px;width:300px;height:200px;background:${color}"></b></div>`;
  const html = `<body style="margin:0"><div style="height:1080px;background:#0000ff"></div>${block("#ffffff")}<div class="done">${block("#ff0000", ' data-sweep="0"')}</div></body>`;
  const studio = await openStudio();
  const out = join(tmp, "film.mp4");
  try {
    await studio.film({
      html, height: 1480, seconds: 6 / FPS,
      shows: [{ at: 0, x: 0, y: 0, w: 1920, h: 1080, sheetY: 0 }, { at: 1 / FPS, x: 0, y: 600, w: 1920, h: 200, sheetY: 1080 }],
      sweeps: [{ points: [[2 / FPS, 0], [5 / FPS, 1]], after: 1 / FPS, y: 600, h: 200, sheetY: 1280, plainY: 1080 }],
    }, out, { from: 0, to: 6, over: 0 });
  } finally {
    await studio.close();
  }
  const frames = [...(await framesAt(out, [0, 1, 2, 3, 4, 5].map((n) => n / FPS), { fps: FPS, shrink: 1 })).values()];
  const line = { x: 0, y: 700, width: 1920, height: 1 };
  const near = (n: number, wanted: number) => Math.abs(n - wanted) <= 6;
  const [white, red] = ["#ffffff", "#ff0000"].map((c) => frames.map((f) => f.count(c, line))) as [number[], number[]];
  assert.ok(red.every((n, k) => near(n, [0, 0, 0, 100, 200, 300][k]!)) && white.every((n, k) => near(n, [0, 300, 300, 200, 100, 0][k]!)), `filled ${red.join(" ")}, not yet ${white.join(" ")}`);
  assert.ok(near(frames[3]!.count("#ff0000", { x: 400, y: 600, width: 100, height: 200 }) / 200, 100), "it is filled from its left, over its whole height");
  const shown = [[0, 596], [604, 192], [804, 276]].map(([y, height]) => frames[1]!.count("#ffffff", { x: 400, y: y!, width: 300, height: height! }));
  assert.deepEqual(shown, [0, 300 * 192, 0], "the strip lies in its place");
  assert.equal(frames[5]!.count("#ff0000", { x: 0, y: 0, width: 1920, height: 596 }) + frames[5]!.count("#ff0000", { x: 0, y: 804, width: 1920, height: 276 }), 0);

  passed = true;
} finally {
  await finish(passed);
}
