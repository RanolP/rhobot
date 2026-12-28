// Checks: one song's chorus as a karaoke video takes it: who times each line, its melody, and where the song's own video begins under it. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cutSong } from "../../src/media/karaoke-cut.ts";
import { FILM } from "../check-film.ts";
import { cutOf, near, newDir, row, SONGS } from "../check-cut.ts";
import { heard, songsWith, sourcesIn } from "../check-karaoke.ts";
import { finish, together } from "../check-light.ts";

let passed = false;
const dir = newDir();
try {
  const sources = sourcesIn(dir);
  const { songs } = songsWith()[0]!;
  const song = songs[0]!;
  // What the checks of the picture and the sound begin with.
  assert.deepEqual(songs, SONGS);
  await together(
    async () => {
      // The voice does not time the second line, the note does.
      const cut = await cutSong({ ...song, given: [["かきくけ", 4.7, 6.3]] }, { ...sources, timing: async (_s, _f, _n, lines) => heard(lines, [1]) });
      assert.equal(cut.timing, "of 2 lines 0 by the tuning file, 1 by the voice, 1 by the note");
      const [line] = cut.lines.slice(1);
      assert.deepEqual([line?.glyphs[0]?.start, line?.glyphs.at(-1)?.end].map((s) => s?.toFixed(3)), ["4.700", "6.300"],"the second line by the note's time");
      assert.deepEqual([cut.guide, cut.behind], [[], undefined]);
    },
    async () => {
      // Of the melody only what is sung on the screen: not the note before the first word; one note runs until the next.
      const film = join(dir, "film.mp4");
      writeFileSync(film, FILM);
      const cut = await cutSong(song, { ...sources, video: async () => ({ file: film, later: -1 }), timing: async (_s, _f, _n, lines) => ({ ...heard(lines), melody: [[0.6, 1.6, 81], [2.8, 3.4, 81], [3.3, 4, 81]] }) });
      assert.deepEqual(near({ ...cut, behind: undefined, guide: [], timing: "" }), near(cutOf(song, cut.file, [row("あいうえ", 2.6), row("かきくけ", 4.6)])));
      assert.equal(cut.guide.length, 2);
      assert.ok(cut.guide.every(([from]) => from + cut.start > 2.5), JSON.stringify(cut.guide));
      // The backing began a second after the video, so the cut begins a second further on in that.
      assert.deepEqual([cut.behind?.file, cut.behind?.at], [film, cut.start + 1]);
    },
    () => assert.rejects(cutSong({ ...song, from: 11.5, to: 14 }, { ...sources, timing: async (_s, _f, _n, lines) => heard(lines) }), /chorus/),
  );
  passed = true;
} finally {
  rmSync(dir, { recursive: true, force: true });
  await finish(passed);
}
