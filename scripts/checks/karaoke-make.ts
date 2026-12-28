// Checks: a karaoke video from a note's songs to its files: the video, its description and what is told of it (its steps: karaoke-cut.ts, karaoke-join.ts). Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { ffBinary } from "../../src/media/ff.ts";
import type { Join, Sheet } from "../../src/media/karaoke-size.ts";
import { makeKaraoke } from "../../src/media/karaoke.ts";
import { LEVEL, newDir } from "../check-cut.ts";
import { heard, songsWith, sourcesIn } from "../check-karaoke.ts";
import { finish } from "../check-light.ts";
import { ROUGH } from "../check-video.ts";

let passed = false;
const dir = newDir();
try {
  const songs = songsWith((_s, i) => (i === 1 ? { held: "no good backing" } : {}));
  // A grey film of the length asked for: how it is really filmed is the matter of karaoke-join.ts and karaoke-film.ts.
  let closed = 0;
  const studio = Promise.resolve({
    film: async (_sheet: Sheet, out: string, { from, to }: Join) => { await promisify(execFile)(ffBinary("ffmpeg")!, ["-loglevel", "error", "-f", "lavfi", "-i", `color=gray:s=48x32:r=${ROUGH.fps}`, "-frames:v", String(to - from), out]); },
    close: async () => { closed++; },
  });
  const got = await makeKaraoke(songs, { concept: "시험", seed: 3, loudness: LEVEL, ...ROUGH }, { ...sourcesIn(dir), lyrics: async () => [{ duration: 12, syncedLyrics: "[00:02.60] あいうえ\n[00:04.60]\n[00:10.60] さし" }], out: dir, timing: async (_s, _f, _n, lines) => ({ ...heard(lines), melody: [[2.8, 3.4, 81]] }), studio });
  assert.equal(closed, 1);
  assert.deepEqual([got.video, got.description], [join(dir, "시험-3", "video.mp4"), join(dir, "시험-3", "description.txt")]);
  assert.deepEqual(got.songs.map((s) => [s.title, s.at, s.timing]), [["ひとつ", 0, "of 1 lines 0 by the tuning file, 1 by the voice, 0 by the note"]]);
  assert.match(got.songs[0]!.guide, /^1 notes by the tuning file, raised \d+ dB$/);
  assert.deepEqual(got.left_out, [{ title: "ふたつ", why: "no good backing" }]);
  assert.match(readFileSync(got.description, "utf8"), /^0:00 ひとつ \/ 作者$[^]*^© 作者$/m);
  assert.ok(readFileSync(got.video).length > 1000);
  passed = true;
} finally {
  rmSync(dir, { recursive: true, force: true });
  await finish(passed);
}
