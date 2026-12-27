// Checks: a karaoke video over the song's own video: which second of that is behind, how a long kanji fills, and the colour of each singer. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { makeKaraoke } from "../../src/media/karaoke.ts";
import { openStudio } from "../../src/media/karaoke-film.ts";
import { ffBinary } from "../../src/media/video.ts";
import { newDir, READ, sourcesIn } from "../check-karaoke.ts";
import { finish } from "../check-light.ts";
import { framesAt, ROUGH } from "../check-video.ts";

let passed = false;
const dir = newDir();
const studio = openStudio(ROUGH.fps, ROUGH.shrink);
try {
  const song = { id: "aaaaaaaaaaa", title: "ひとつ", artist: "作者", from: 4, to: 9.5, shift: 0 };
  // A kanji sung on several notes, some long and some short, is filled a little further every tenth of a second, never back; what a singer of two sings alone has that singer's colour.
  const parts = [{ name: "가", color: "#FFD24A" }, { name: "나", color: "#6CC4FF" }];
  // Behind it runs the song's own video, here grey and from its sixth second on white, darkened: the backing began a second after it, so that is the clip's fifth.
  const clip = join(dir, "clip.mp4");
  const drawn = promisify(execFile)(ffBinary("ffmpeg")!, ["-loglevel", "error", "-f", "lavfi", "-i", "color=gray:s=320x240:r=5:d=6,format=yuv420p", "-f", "lavfi", "-i", "color=white:s=320x240:r=5:d=8,format=yuv420p", "-filter_complex", "[0:v][1:v]concat,pad=426:240:(ow-iw)/2:0[v]", "-map", "[v]", clip]);
  const two = await makeKaraoke([{ name: "둘", songs: [{ ...song, parts }] }], { concept: "둘", seed: 1, ...ROUGH }, {
    ...sourcesIn(dir, "[00:04.00] 脆\n[00:06.00] かきくけ\n[00:08.00]"), video: async () => (await drawn, { file: clip, later: -1 }), studio,
    timing: async () => ({ lines: [
      { units: [[0, 1, 4]], phrases: [[0, []]], by: "score", times: [[4, 5.6, [4, 4.2, 5, 5.3]]], voices: [0] },
      { units: [[0, 4, 4]], phrases: [[0, []]], by: "score", times: [[6, 7, [6, 6.25, 6.5, 6.75]]], voices: [1] },
      READ["さし"]!,
    ] }),
  });
  const filling = Array.from({ length: 16 }, (_, k) => 4.05 + k * 0.1);
  const frames = await framesAt(two.video, [...filling, 4.8, 5.2, 6.9]);
  const spanOf = (at: number, tint: string, width: number) => frames.get(at)!.count(tint, { x: 255, y: 290, width, height: 120 });
  const grown = filling.map((at) => spanOf(at, "#FFD24A", 126));
  assert.ok(grown.every((n, k) => k === 0 || n >= grown[k - 1]! - 20) && new Set(grown).size > 11 && grown.at(-1)! > 5000, `the kanji's fill: ${grown.join(" ")}`);
  const corner = (at: number) => frames.get(at)!.green({ x: 1800, y: 960, width: 100, height: 100 });
  assert.ok(corner(4.8) > 40 && corner(4.8) < 80 && corner(5.2) > 90 && corner(5.2) < 135, `the video behind: ${corner(4.8)} and then ${corner(5.2)}`);
  const sung = [spanOf(6.9, "#6CC4FF", 1470), spanOf(6.9, "#FFA8FF", 1470)];
  assert.ok(sung[0]! > 3000 && sung[1]! < 50, `the second singer's colour, and the common one: ${sung.join(" ")}`);

  passed = true;
} finally {
  await (await studio).close();
  rmSync(dir, { recursive: true, force: true });
  await finish(passed);
}
