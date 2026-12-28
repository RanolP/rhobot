// Checks: a karaoke picture over the song's own video: which second of that is behind, how a long kanji fills, and which singer has which colour (as it
// comes out: karaoke-video.ts). The letters are painted blocks here, not Chrome's. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { openStudio } from "../../src/media/karaoke-film.ts";
import { barsOff } from "../../src/media/karaoke-picture.ts";
import { clipSheet } from "../../src/media/karaoke-sheet.ts";
import { ffBinary } from "../../src/media/video.ts";
import { blockAt, blocks } from "../check-blocks.ts";
import { cutOf, newDir, READ } from "../check-karaoke.ts";
import { finish } from "../check-light.ts";
import { framesAt, ROUGH } from "../check-video.ts";

let passed = false;
const dir = newDir();
try {
  // A kanji sung on several notes, some long and some short, is filled a little further every tenth of a second, never back; what a singer of two sings alone has that singer's colour.
  const parts = [{ name: "가", color: "#FFD24A" }, { name: "나", color: "#6CC4FF" }];
  const song = { id: "aaaaaaaaaaa", title: "ひとつ", artist: "作者", from: 4, to: 9.5, shift: 0, parts };
  const cut = cutOf(song, "", () => ({ lines: [
    { units: [[0, 1, 4]], phrases: [[0, []]], by: "score", times: [[4, 5.6, [4, 4.2, 5, 5.3]]], voices: [0] },
    { units: [[0, 4, 4]], phrases: [[0, []]], by: "score", times: [[6, 7, [6, 6.25, 6.5, 6.75]]], voices: [1] },
    READ["さし"]!,
  ] }), "[00:04.00] 脆\n[00:06.00] かきくけ\n[00:08.00]");
  // Behind it runs the song's own video, here grey and from its sixth second on white, darkened: the backing began a second after it, so that is the clip's fifth.
  const clip = join(dir, "clip.mp4");
  await promisify(execFile)(ffBinary("ffmpeg")!, ["-loglevel", "error", "-f", "lavfi", "-i", "color=gray:s=320x240:r=5:d=6,format=yuv420p", "-f", "lavfi", "-i", "color=white:s=320x240:r=5:d=8,format=yuv420p", "-filter_complex", "[0:v][1:v]concat,pad=426:240:(ow-iw)/2:0[v]", "-map", "[v]", clip]);
  const at = cut.start + 1;
  const crop = await barsOff(clip, at, cut.seconds);
  assert.equal(crop, "crop=320:240:52:0", "the bars at its sides");
  const sheet = clipSheet({ concept: "둘", song, index: 0, total: 1, start: cut.start, seconds: cut.seconds, lines: cut.lines, video: true });
  const video = join(dir, "video.mp4");
  const studio = await openStudio(ROUGH.fps, ROUGH.shrink, blocks);
  await studio.film(sheet, video, { from: 0, to: Math.round(cut.seconds * ROUGH.fps), over: 0, behind: { file: clip, at, crop } });
  const filling = Array.from({ length: 16 }, (_, k) => 4.05 + k * 0.1);
  const frames = await framesAt(video, [...filling, 4.8, 5.2]);
  const grown = filling.map((s) => frames.get(s)!.count("#FFA8FF", { ...blockAt(0), y: 290, height: 120 }));
  assert.ok(grown.every((n, k) => k === 0 || n >= grown[k - 1]! - 20) && new Set(grown).size > 11 && grown.at(-1)! > 5000, `the kanji's fill: ${grown.join(" ")}`);
  const corner = (s: number) => frames.get(s)!.green({ x: 1800, y: 960, width: 100, height: 100 });
  assert.ok(corner(4.8) > 40 && corner(4.8) < 80 && corner(5.2) > 90 && corner(5.2) < 135, `the video behind: ${corner(4.8)} and then ${corner(5.2)}`);
  const colourOf = (ch: string) => new Set([...sheet.html.matchAll(/<b([^>]*) data-sweep="\d+" data-ch="([^"]+)"/g)].filter((m) => m[2] === ch).map((m) => m[1]));
  for (const [ch, color] of [["脆", "#FFD24A"], ["か", "#6CC4FF"], ["け", "#6CC4FF"]] as const) assert.deepEqual([...colourOf(ch)], [` style="--part:${color}"`], `the singer of ${ch}`);
  passed = true;
} finally {
  rmSync(dir, { recursive: true, force: true });
  await finish(passed);
}
