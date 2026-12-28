// Checks: one song's karaoke picture as Chrome paints it, whose fill and Hangul are measured in its frames (as a film: karaoke-film.ts; two songs and their sound: karaoke-join.ts). Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { ffBinary } from "../../src/media/ff.ts";
import { play, smaller } from "../../src/media/karaoke-frame.ts";
import { clipSheet } from "../../src/media/karaoke-sheet.ts";
import { openStills } from "../../src/media/karaoke-still.ts";
import { cutOf, heard, songsWith } from "../check-karaoke.ts";
import { finish } from "../check-light.ts";
import { onBlack, ROUGH, type Frame } from "../check-video.ts";

let passed = false;
const studio = openStills(ffBinary("ffmpeg")!, ROUGH.shrink);
try {
  const parts = [{ name: "가", color: "#FFD24A" }, { name: "나", color: "#6CC4FF" }];
  const song = songsWith(() => ({ parts }))[0]!.songs[0]!;
  // Both sing the first line, the second of the two the other alone.
  const cut = cutOf(song, "", (lines) => { const timing = heard(lines); return { ...timing, lines: timing.lines.map((line, i) => (i === 1 ? { ...line, voices: [1, 1, 1, 1] } : line)) }; });
  const sheet = clipSheet({ concept: "시험", song, index: 0, total: 1, start: cut.start, seconds: cut.seconds, lines: cut.lines });
  const { frame, to } = play(await (await studio).picture(sheet), smaller(sheet, ROUGH.shrink), ROUGH.fps, ROUGH.shrink);
  const frames = new Map<number, Frame>();
  let n = 0;
  for (const s of [2.2, 3.55, 5.55]) {
    while (n <= Math.ceil(s * ROUGH.fps - 1e-4)) to(n++);
    frames.set(s, onBlack(frame));
  }
  const share = (at: number, color: string, x: number, region = { y: 290, width: 220, height: 126 }) => frames.get(at)!.count(color, { x, ...region }) / (region.width * region.height);
  // The first row is four kana sung from 2.6s on over 1.8s: at 3.55s its first half is filled and its second is not.
  const [left, right, before] = [share(3.55, "#FFA8FF", 262), share(3.55, "#FFA8FF", 520), share(2.2, "#FFA8FF", 262)];
  assert.ok(left > 0.08 && right < 0.02 && before < 0.02, `fill: left ${left}, right ${right}, before ${before}`);
  // The second line, sung on almost without a rest, goes on in the same row.
  const [begun, open] = [share(5.55, "#6CC4FF", 810), share(5.55, "#6CC4FF", 1068)];
  assert.ok(begun > 0.08 && open < 0.02, `fill of the second line: left ${begun}, right ${open}`);
  // In the colour of the one who sings it alone, not the common one.
  assert.ok(share(5.55, "#FFA8FF", 810) < 0.02, "the second singer's line has the common colour");
  // The Hangul stands in one piece under the middle of its word, not letter by letter under あ and え, and is filled along: 아이 by now, 우에 not yet.
  const read = { y: 440, width: 100, height: 70 };
  const [said, unsaid] = [share(3.55, "#FFA8FF", 394, read), share(3.55, "#FFA8FF", 522, read)];
  assert.ok(said > 0.08 && unsaid < 0.02, `Hangul: left ${said}, right ${unsaid}`);
  const [whole, beside] = [share(3.55, "#FFFFFF", 522, read), share(3.55, "#FFA8FF", 262, read)];
  assert.ok(whole > 0.08 && beside < 0.02, `the word's Hangul: in the middle ${whole}, at its left edge ${beside}`);
  passed = true;
} finally {
  await (await studio).close();
  await finish(passed);
}
