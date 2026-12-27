// Checks: a karaoke video over the song's own video: where that stands beside the backing, how a long kanji fills, and the colour of each singer. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeKaraoke } from "../../src/media/karaoke.ts";
import { placeOf } from "../../src/media/karaoke-picture.ts";
import { ffBinary } from "../../src/media/video.ts";
import { finish } from "../check-light.ts";

let passed = false;
const dir = mkdtempSync(join(tmpdir(), "check-karaoke-"));
try {
  const tone = join(dir, "tone.wav");
  execFileSync(ffBinary("ffmpeg")!, ["-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=12", tone]);
  const song = { id: "aaaaaaaaaaa", title: "ひとつ", artist: "作者", from: 4, to: 9.5, shift: 0 };
  // A kanji sung on several notes, some long and some short, is filled a little further every tenth of a second, never back; what a singer of two sings alone has that singer's colour.
  const parts = [{ name: "가", color: "#FFD24A" }, { name: "나", color: "#6CC4FF" }];
  // Behind it runs the song's own video, here grey and from its sixth second on white, darkened: the backing began a second after it, so that is the clip's fifth.
  const clip = join(dir, "clip.mp4");
  execFileSync(ffBinary("ffmpeg")!, ["-loglevel", "error", "-f", "lavfi", "-i", "color=gray:s=320x240:r=25:d=6,format=yuv420p", "-f", "lavfi", "-i", "color=white:s=320x240:r=25:d=8,format=yuv420p", "-f", "lavfi", "-i", "anoisesrc=d=60:a=0.3:seed=3,volume='if(lt(mod(t\\,1.7)\\,0.1)+lt(mod(t*t/9\\,2.3)\\,0.2)\\,1\\,0.02)':eval=frame", "-filter_complex", "[0:v][1:v]concat,pad=426:240:(ow-iw)/2:0[v]", "-map", "[v]", "-map", "2:a", clip]);
  const later = join(dir, "later.wav");
  execFileSync(ffBinary("ffmpeg")!, ["-loglevel", "error", "-i", clip, "-vn", "-af", "adelay=2500:all=1", later]);
  const place = await placeOf(clip, later);
  assert.ok(Math.abs(place.later - 2.5) < 0.03 && place.alike > 0.8 && place.next < 0.5, `the video's place: ${JSON.stringify(place)}`);
  const two = await makeKaraoke([{ name: "둘", songs: [{ ...song, parts }] }], { concept: "둘", seed: 1 }, {
    backing: async () => tone, lyrics: async () => [{ duration: 12, syncedLyrics: "[00:04.00] 脆\n[00:06.00] かきくけ\n[00:08.00]" }], video: async () => ({ file: clip, later: -1 }), out: dir,
    timing: async () => ({ lines: [
      { units: [[0, 1, 4]], phrases: [[0, []]], by: "score", times: [[4, 5.6, [4, 4.2, 5, 5.3]]], voices: [0] },
      { units: [[0, 4, 4]], phrases: [[0, []]], by: "score", times: [[6, 7, [6, 6.25, 6.5, 6.75]]], voices: [1] },
    ] }),
  });
  const spanOf = (at: number, tint: [number, number, number], width: number) => {
    const raw = spawnSync(ffBinary("ffmpeg")!, ["-loglevel", "error", "-ss", String(at), "-i", two.video, "-frames:v", "1", "-vf", `crop=${width}:120:255:290`, "-pix_fmt", "rgb24", "-f", "rawvideo", "-"], { maxBuffer: 1e8 }).stdout;
    let n = 0;
    for (let p = 0; p < raw.length; p += 3) if (tint.every((v, k) => Math.abs(raw[p + k]! - v) < 40)) n++;
    return n;
  };
  const grown = Array.from({ length: 16 }, (_, k) => spanOf(4.05 + k * 0.1, [255, 210, 74], 126));
  assert.ok(grown.every((n, k) => k === 0 || n >= grown[k - 1]! - 20) && new Set(grown).size > 11 && grown.at(-1)! > 5000, `the kanji's fill: ${grown.join(" ")}`);
  const corner = (at: number) => spawnSync(ffBinary("ffmpeg")!, ["-loglevel", "error", "-ss", String(at), "-i", two.video, "-frames:v", "1", "-vf", "crop=100:100:1800:960,scale=1:1,format=gray", "-f", "rawvideo", "-"]).stdout[0]!;
  assert.ok(corner(4.8) > 40 && corner(4.8) < 80 && corner(5.2) > 90 && corner(5.2) < 135, `the video behind: ${corner(4.8)} and then ${corner(5.2)}`);
  const sung = [spanOf(6.9, [108, 196, 255], 1470), spanOf(6.9, [255, 168, 255], 1470)];
  assert.ok(sung[0]! > 3000 && sung[1]! < 50, `the second singer's colour, and the common one: ${sung.join(" ")}`);

  passed = true;
} finally {
  rmSync(dir, { recursive: true, force: true });
  await finish(passed);
}
