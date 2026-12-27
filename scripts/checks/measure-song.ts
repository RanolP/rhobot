// Checks: voice_measure's song option finds the voice's own pitch under accompaniment. Runs the real separation (about 20 seconds). Run alone: node scripts/checks/measure-song.ts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { voiceMeasure } from "../../src/media/measure.ts";
import { ffBinary } from "../../src/media/video.ts";
import { finish } from "../check-light.ts";

let passed = false;
const dir = mkdtempSync(join(tmpdir(), "check-measure-song-"));
try {
  const [spoken, alone, mixed] = ["say.aiff", "alone.wav", "mixed.wav"].map((n) => join(dir, n)) as [string, string, string];
  execFileSync("/usr/bin/say", ["-o", spoken, "The quick brown fox jumps over the lazy dog, and then it sings a little song."]);
  const ff = (args: string[]) => execFileSync(ffBinary("ffmpeg")!, ["-loglevel", "error", ...args]);
  ff(["-i", spoken, "-t", "4", "-ac", "2", "-ar", "44100", alone]);
  const chord = "0.15*(sin(2*PI*110*t)+sin(2*PI*220*t)+sin(2*PI*330*t)+sin(2*PI*440*t)+0.5*sin(2*PI*550*t))*exp(-2*mod(t,0.5))";
  ff(["-i", alone, "-f", "lavfi", "-i", `aevalsrc='${chord}':s=44100`, "-filter_complex", "[0][1]amix=inputs=2:duration=first:normalize=0", "-ac", "2", mixed]);

  const median = (r: Record<string, unknown>) => (r["pitch"] as { median: { hz: number } }).median.hz;
  const range = { floor: 60, ceiling: 500 };
  const want = median((await voiceMeasure({ source: alone, ...range })).result);
  const song = (await voiceMeasure({ source: mixed, song: true, ...range })).result;
  const off = (hz: number) => Math.abs(12 * Math.log2(hz / want));
  assert.ok(off(median(song)) < 0.5, `the voice alone ${want} Hz, out of the song ${median(song)} Hz`);
  const naive = median((await voiceMeasure({ source: mixed, ...range })).result);
  assert.ok(off(naive) > 1, `the mix as it is should mislead, or this proves nothing: ${naive} Hz beside ${want} Hz`);
  assert.ok(existsSync((song["vocal"] as { path: string }).path));

  passed = true;
} finally {
  rmSync(dir, { recursive: true, force: true });
  await finish(passed);
}
