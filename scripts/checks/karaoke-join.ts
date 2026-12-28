// Checks: two songs in one karaoke video run into each other, in sound and picture, the second on its own clock, and the first's melody sounds under
// its band. The letters are painted blocks here, not Chrome's (those: karaoke-video.ts). Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { openStudio } from "../../src/media/karaoke-film.ts";
import { joinCuts } from "../../src/media/karaoke-join.ts";
import { blocks } from "../check-blocks.ts";
import { cutOf, heard, LEVEL, newDir, songsWith, toneIn } from "../check-karaoke.ts";
import { finish } from "../check-light.ts";
import { framesAt, ROUGH, soundOf, type Frame } from "../check-video.ts";

/** Each song's sheet has a grey of its own. */
const greys = [60, 160];

let passed = false;
const dir = newDir();
try {
  const tone = toneIn(dir);
  const cuts = songsWith()[0]!.songs.map((song) => {
    const cut = cutOf(song, tone, heard, "[00:02.60] あいうえ\n[00:04.60]");
    return { ...cut, guide: [[2.8, 3.3, 81], [3.3, 4, 81]].map(([a, b, pitch]): [number, number, number] => [a! - cut.start, b! - cut.start, pitch!]) };
  });
  const got = await joinCuts("시험", cuts, join(dir, "out"), { loudness: LEVEL, ...ROUGH, studio: openStudio(ROUGH.fps, ROUGH.shrink, (sheet) => blocks(sheet, greys.shift())) });
  assert.equal(got.starts.length, 2);
  const joint = got.starts[1]!;
  const [frames, sound, melody] = await Promise.all([framesAt(got.video, [joint + 0.4, joint + 1.1, joint + 1.7, joint + 2.2, joint + 3.55]), soundOf(got.video), soundOf(got.video, "bandpass=f=880:width_type=h:w=60,bandpass=f=880:width_type=h:w=60")]);
  // Four kana sung from 2.6s on over 1.8s: at 3.55s two of them are filled, in the second song by its own clock.
  const filled = (s: number, x: number) => frames.get(joint + s)!.count("#FFA8FF", { x, y: 304, width: 240, height: 120 }) / (240 * 120);
  const [left, right, before] = [filled(3.55, 264), filled(3.55, 536), filled(2.2, 264)];
  assert.ok(left > 0.95 && right < 0.1 && before === 0, `fill: left ${left}, right ${right}, before ${before}`);
  // Where one takes over from the other the sound does not fall away, and its picture lies half over the last one's.
  const levels = [-0.8, 0.2, 0.6, 1, 1.4, 1.8].map((s) => sound.mean(joint + s, 0.2));
  assert.ok(Math.min(...levels.slice(1)) > levels[0]! - 2, `the sound over the change: ${levels.join(" ")}`);
  const [ended, halfway, begun] = [0.4, 1.1, 1.7].map((s) => frames.get(joint + s)!) as [Frame, Frame, Frame];
  const whole = ended.apart(begun);
  assert.ok(whole > 5 && [ended, begun].every((x) => Math.abs(halfway.apart(x) / whole - 0.5) < 0.15), `the picture halfway is ${halfway.apart(ended)} and ${halfway.apart(begun)} off its ends, which are ${whole} apart`);
  // The melody (880 Hz) sounds under the band (440 Hz) where its notes are.
  const [with_, without] = [melody.most(2.9, 0.4), melody.most(4.4, 0.4)];
  assert.ok(with_ > without + 4 && with_ < -14, `melody ${with_}, without ${without}`);
  passed = true;
} finally {
  rmSync(dir, { recursive: true, force: true });
  await finish(passed);
}
