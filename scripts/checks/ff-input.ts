// Checks: a file is told by its first bytes, and its length is read from what FFmpeg prints. Run alone: node scripts/checks/ff-input.ts.
import assert from "node:assert/strict";
import { durationOf, formatOf } from "../../src/media/ff-input.ts";
import { finish } from "../check-light.ts";

let passed = false;
try {
  assert.deepEqual([[0x89, 0x50, 0x4e, 0x47], [0xff, 0xd8, 0xff, 0xe0], [0xff, 0xf1, 0x50], [0xff, 0xfb, 0x90], [0x3c, 0x68, 0x74, 0x6d]].map((b) => formatOf(new Uint8Array(b))), ["image", "image", "aac", "mp3", undefined]);
  assert.equal(durationOf("Input #0, mov\n  Duration: 01:02:03.50, start: 0.000000, bitrate: 1 kb/s"), 3723.5);
  assert.equal(durationOf("  Duration: N/A, bitrate: N/A"), undefined);
  passed = true;
} finally {
  await finish(passed);
}
