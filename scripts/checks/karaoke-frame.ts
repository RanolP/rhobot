// Checks: the frames of a karaoke clip as they are reckoned out of its sheet's picture, with no Chrome and no FFmpeg (as filmed: karaoke-film.ts). Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { mix, play, whole } from "../../src/media/karaoke-frame.ts";
import { finish } from "../check-light.ts";

let passed = false;
try {
  // Sixteen rows of the screen, a quarter of the size: from frame 1 on they show the sheet's first strip, and from 2 to 4 the points 100..200 of them come from its second.
  const plane = (from: number, to: number, lines: number, width: number) => Buffer.concat([Buffer.alloc(lines * width, from), Buffer.alloc(lines * width, to)]);
  const stills = { width: 480, planes: [plane(200, 150, 16, 480), plane(100, 90, 8, 240), plane(110, 80, 8, 240), plane(255, 255, 16, 480)] as [Buffer, Buffer, Buffer, Buffer] };
  const sheet = { html: "", height: 32, seconds: 1, shows: [{ at: 0.1, x: 0, y: 64, w: 480, h: 16, sheetY: 0 }], sweeps: [{ points: [[0.2, 0], [0.4, 1]] as [number, number][], after: 0.1, y: 64, h: 16, sheetY: 16, plainY: 0 }] };
  const { frame, to } = play({ stills, edges: [[100, 200]] }, sheet, 10, 4);
  const [luma, chroma] = [480 * 270, 240 * 135];
  const filledTo = () => frame.subarray(480 * 70, 480 * 71).filter((v) => v === 150).length;
  const seen = [0, 1, 2, 3, 4].map((n) => { to(n); return [filledTo(), frame[480 * 64], frame[480 * 63 + 9], frame[480 * 80 + 9]]; });
  assert.deepEqual(seen, [[0, 0, 0, 0], [0, 200, 0, 0], [0, 200, 0, 0], [50, 200, 0, 0], [100, 200, 0, 0]]);
  assert.deepEqual([49, 50, 99, 100].map((x) => [frame[luma + 240 * 33 + x], frame[luma + chroma + 240 * 33 + x]]), [[100, 110], [90, 80], [90, 80], [100, 110]], "the colour is filled with it");
  // A quarter of the way to the next picture: where only one of them has something it keeps its colour and is that much there.
  const next = Buffer.alloc(frame.length);
  next.fill(40, 0, luma).fill(255, luma + 2 * chroma);
  const between = Buffer.alloc(frame.length);
  mix(frame, next, 0.25, between, 480);
  const there = luma + 2 * chroma;
  assert.deepEqual([between[480 * 64], between[there + 480 * 64], between[0], between[there]], [160, 255, 40, 64]);

  // A picture that Chrome left letters out of, in a strip through the filled row, is not taken for a whole one. Ground 40, outline 24, letter 200 and, filled, 150.
  const still = (strip: number) => {
    const luma = Buffer.alloc(1920 * 280, 40);
    for (const [top, ink] of [[0, 200], [140, 150]] as const) for (let y = 20; y < 120; y++) {
      if (top === 140 && y < 20 + strip) continue;
      for (let x = 100; x < 200; x++) luma[(top + y) * 1920 + x] = x < 110 || x >= 190 || y < 30 || y >= 110 ? 24 : ink;
    }
    return whole({ width: 1920, planes: [luma, luma, luma, Buffer.alloc(luma.length, 255)] }, [{ h: 140, plainY: 0, sheetY: 140 }], [[90, 210]]);
  };
  assert.deepEqual([still(0), still(50)], [true, false]);

  passed = true;
} finally {
  await finish(passed);
}
