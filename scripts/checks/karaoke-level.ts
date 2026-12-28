// Checks: every backing is brought to one level in a karaoke clip's sound, by the filter a real video gets (karaoke-join.ts has the rest of the sound, with a quicker one). Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { clipSound } from "../../src/media/karaoke-sound.ts";
import { newDir } from "../check-cut.ts";
import { finish } from "../check-light.ts";
import { writeWav } from "../check-sound.ts";
import { soundOf } from "../check-video.ts";

let passed = false;
const dir = newDir();
try {
  // A backing recorded at -33 dB comes out at about -14, like any other.
  const quiet = writeWav(join(dir, "quiet.wav"), 6, (t) => Math.sin(2 * Math.PI * 440 * t) / 32);
  const { wav } = await clipSound({ file: quiet, guide: [], start: 0, seconds: 6 }, join(dir, "0"), { first: true, last: true });
  const level = (await soundOf(wav)).mean(1, 2);
  assert.ok(Math.abs(level + 14) < 3, `the level is ${level} dB`);
  passed = true;
} finally {
  rmSync(dir, { recursive: true, force: true });
  await finish(passed);
}
