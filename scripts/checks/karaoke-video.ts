// Checks: one song's real karaoke video, whose fill and Hangul are measured in what comes out (two songs and their sound: karaoke-join.ts). Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { makeKaraoke } from "../../src/media/karaoke.ts";
import { openStudio } from "../../src/media/karaoke-film.ts";
import { heard, newDir, songsWith, sourcesIn } from "../check-karaoke.ts";
import { finish } from "../check-light.ts";
import { framesAt, ROUGH } from "../check-video.ts";

let passed = false;
const dir = newDir();
const studio = openStudio(ROUGH.fps, ROUGH.shrink);
try {
  // The voice does not time the second line, the note does.
  const parts = [{ name: "가", color: "#FFD24A" }, { name: "나", color: "#6CC4FF" }];
  const got = await makeKaraoke(songsWith(() => ({ parts, given: [["かきくけ", 4.6, 6.4]] })), { concept: "시험", only: ["ひとつ"], ...ROUGH }, {
    ...sourcesIn(dir), studio,
    // Both sing the first line, the second of the two the other alone.
    timing: async (_s, _f, _n, lines) => { const timing = heard(lines, [1]); return { ...timing, lines: timing.lines.map((line, i) => (i === 1 ? { ...line, voices: [1, 1, 1, 1] } : line)) }; },
  });
  assert.deepEqual([got.songs.map((s) => s.timing), got.left_out], [["of 2 lines 0 by the tuning file, 1 by the voice, 1 by the note"], []]);
  assert.ok(readFileSync(got.description, "utf8").includes("© 作者"));
  const frames = await framesAt(got.video, [2.2, 3.55, 5.55]);
  const share = (at: number, color: string, x: number, region = { y: 290, width: 220, height: 126 }) => frames.get(at)!.count(color, { x, ...region }) / (region.width * region.height);
  // The first row is four kana sung from 2.6s on over 1.8s: at 3.55s its first half is filled and its second is not.
  const [left, right, before] = [share(3.55, "#FFA8FF", 262), share(3.55, "#FFA8FF", 520), share(2.2, "#FFA8FF", 262)];
  assert.ok(left > 0.08 && right < 0.02 && before < 0.02, `fill: left ${left}, right ${right}, before ${before}`);
  // The second line, sung on almost without a rest, goes on in the same row, by the note's time.
  const [begun, open] = [share(5.55, "#6CC4FF", 810), share(5.55, "#6CC4FF", 1068)];
  assert.ok(begun > 0.08 && open < 0.02, `fill by the note: left ${begun}, right ${open}`);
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
  rmSync(dir, { recursive: true, force: true });
  await finish(passed);
}
