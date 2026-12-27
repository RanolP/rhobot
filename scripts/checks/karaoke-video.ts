// Checks: one real two-clip karaoke video, whose fill, sound and backdrop are measured in what comes out. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeKaraoke, parseSongs } from "../../src/media/karaoke.ts";
import { readLines, type Line, type Timing } from "../../src/media/karaoke-timing.ts";
import { ffBinary } from "../../src/media/video.ts";
import { finish } from "../check-light.ts";
import { framesAt, soundOf, type Frame } from "../check-video.ts";

let passed = false;
const dir = mkdtempSync(join(tmpdir(), "check-karaoke-"));
try {
  const concepts = parseSongs("## 시험\n- 4-9.5 [ひとつ](https://youtu.be/aaaaaaaaaaa) 作者 | 반주 https://example.com/a.wav | 표기 © 作者\n- 4-9.5 [ふたつ](https://youtu.be/bbbbbbbbbbb) 作者");
  const lrc = "[00:04.00] あいうえ\n[00:06.00] かきくけ\n[00:08.00]\n[00:12.00] さし";
  const tone = join(dir, "tone.wav");
  execFileSync(ffBinary("ffmpeg")!, ["-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=12", tone]);
  const songs = [{ name: "시험", songs: concepts[0]!.songs.map((s) => ({ ...s, shift: 0 })) }];
  let reading: Promise<Timing> | undefined;
  /** The lines read and heard:every mora takes 0.45s, but for the lines left out. */
  const heard = async (lines: readonly Line[], deaf: number[] = []): Promise<Timing> => {
    // Every song has the same lines: they are read once.
    const read = await (reading ??= readLines(lines, {}));
    return { lines: read.lines.map((r, i) => {
      let at = lines[i]!.start;
      return deaf.includes(i) ? r : { ...r, times: r.units.map(([, , n]) => [at, at += n * 0.45, Array.from({ length: n }, (_, m) => at - (n - m) * 0.45)]) };
    }) };
  };
  // What nothing times is an error that names it, for every song at once, and no video; a time in the note mends it, one that fits no such word is an error too.
  const deaf = { backing: async () => tone, lyrics: async () => [{ duration: 12, syncedLyrics: lrc }], timing: async (_s: unknown, _f: string, _n: number, lines: Line[]) => heard(lines, [1]), video: async () => undefined, out: dir };
  const failed = async (given?: [string, number, number][]) => makeKaraoke([{ name: "시험", songs: songs[0]!.songs.map((s) => ({ ...s, ...(given ? { given } : {}) })) }], { concept: "시험" }, deaf).then(() => "", (e: Error) => e.message);
  assert.match(await failed(), /2 of 2 songs[^]*ひとつ: .*"かきくけ" \(somewhere in [^]*ふたつ: .*"かきくけ"/);
  assert.match(await failed([["さし", 6, 7]]), /시각 さし=6-7 fits no word/);
  await assert.rejects(makeKaraoke(concepts, { concept: "시험", only: ["ふたつ"] }), /ふたつ: no backing track/);

  songs[0]!.songs[1]!.given =[["かきくけ", 6, 7.8]];
  const got = await makeKaraoke(songs, { concept: "시험", seed: 1, fps: 10 }, { ...deaf, timing: async (s, _f, _n, lines) => ({ ...(await heard(lines, s.given ? [1] : [])), melody: [[2, 3, 81], [4.2, 4.8, 81], [4.7, 5.4, 81]] }) });
  assert.deepEqual([got.songs.length, got.left_out.length, got.songs.map((s) => s.timing).sort()], [2, 0, ["of 2 lines 0 by the tuning file, 1 by the voice, 1 by the note", "of 2 lines 0 by the tuning file, 2 by the voice, 0 by the note"]]);
  assert.ok(readFileSync(got.description, "utf8").includes("© 作者"));
  // The first row is four kana sung from 4s on over 1.8s: at 4.95s its first half is filled and its second is not. The second clip runs on its own clock.
  const joint = got.songs[1]!.at;
  const [frames, sound, melody] = await Promise.all([framesAt(got.video, [...[0, joint].flatMap((from) => [from + 4.95, from + 3.6]), joint + 0.4, joint + 1.1, joint + 1.7]), soundOf(got.video), soundOf(got.video, "bandpass=f=880:width_type=h:w=60,bandpass=f=880:width_type=h:w=60")]);
  const share = (at: number, color: string, x: number, region = { y: 290, width: 220, height: 126 }) => frames.get(at)!.count(color, { x, ...region }) / (region.width * region.height);
  for (const from of [0, joint]) {
    const [left, right, before] = [share(from + 4.95, "#FFA8FF", 262), share(from + 4.95, "#FFA8FF", 520), share(from + 3.6, "#FFA8FF", 262)];
    assert.ok(left > 0.08 && right < 0.02 && before < 0.02, `fill at ${from}: left ${left}, right ${right}, before ${before}`);
    // The Hangul stands in one piece under the middle of its word, not letter by letter under あ and え, and is filled along: 아이 by now, 우에 not yet.
    const read = { y: 440, width: 100, height: 70 };
    const [said, unsaid] = [share(from + 4.95, "#FFA8FF", 394, read), share(from + 4.95, "#FFA8FF", 522, read)];
    assert.ok(said > 0.08 && unsaid < 0.02, `Hangul at ${from}: left ${said}, right ${unsaid}`);
    const [whole, beside] = [share(from + 4.95, "#FFFFFF", 522, read), share(from + 4.95, "#FFA8FF", 262, read)];
    assert.ok(whole > 0.08 && beside < 0.02, `the word's Hangul at ${from}: in the middle ${whole}, at its left edge ${beside}`);
  }
  // Songs run into each other: where one takes over from the other the sound does not fall away, and its picture lies half over the last one's.
  const levels = [-1, 0.2, 0.6, 1, 1.4, 1.8].map((s) => sound.mean(joint + s, 0.2));
  assert.ok(Math.min(...levels.slice(1)) > levels[0]! - 2, `the sound over the change: ${levels.join(" ")}`);
  const [ended, halfway, begun] = [0.4, 1.1, 1.7].map((s) => frames.get(joint + s)!) as [Frame, Frame, Frame];
  const apart = (a: Frame, b: Frame) => a.apart(b);
  assert.ok(apart(ended, begun) > 5 && [ended, begun].every((x) => Math.abs(apart(halfway, x) / apart(ended, begun) - 0.5) < 0.15), `the picture halfway is ${apart(halfway, ended)} and ${apart(halfway, begun)} off its ends, which are ${apart(ended, begun)} apart`);

  // The melody (880 Hz) sounds under the band (440 Hz), but not what the file sings before the first word.
  assert.equal(got.songs[0]!.guide, "2 notes");
  const [with_, without, early] = [melody.most(4.3, 0.4), melody.most(6.5, 0.4), melody.most(2.3, 0.4)];
  assert.ok(with_ > without + 4 && with_ < -14 && early < with_ - 4, `melody ${with_}, without ${without}, before the words ${early}`);

  passed = true;
} finally {
  rmSync(dir, { recursive: true, force: true });
  await finish(passed);
}
