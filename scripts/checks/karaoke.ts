// Checks: the karaoke pipeline's parsing and timing, and one real two-clip video whose fill is measured in the picture. Run alone: node scripts/checks/karaoke.ts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chooseTrack, chorusOf, joinShort, makeKaraoke, parseLrc, parseLyricsfile, parseSongs, pickLyrics, rowsOf, shuffled } from "../../src/media/karaoke.ts";
import { readLines } from "../../src/media/karaoke-timing.ts";
import { imageMeasure }from "../../src/media/measure.ts";
import { ffBinary } from "../../src/media/video.ts";
import { finish } from "./fixture.ts";

let passed = false;
const dir = mkdtempSync(join(tmpdir(), "check-karaoke-"));
try {
  const concepts = parseSongs([
    "## 시험", "설명", "",
    "- 4-9.5 [ひとつ](https://youtu.be/aaaaaaaaaaa) 作者 | 반주 https://example.com/a?dl=0#[Master] | 밀기 0.5 | 표기 © 作者",
    "- 4-9.5 [ふたつ](https://youtu.be/bbbbbbbbbbb) 作者",
    "## 메모", "- 그냥 줄",
  ].join("\n"));
  assert.deepEqual(concepts.map((c) => [c.name, c.songs.length]), [["시험", 2]]);
  assert.deepEqual(concepts[0]!.songs[0], { id: "aaaaaaaaaaa", title: "ひとつ", artist: "作者", from: 4, to: 9.5, shift: 0.5, backing: "https://example.com/a?dl=0#[Master]", credit: "© 作者" });

  // Word times: a word starts on its own time whatever stands before it, and a word is not drawn out over a long rest.
  const yaml = "version: '1.0'\nmetadata:\n  title: x\nlines:\n- text: あい うえ\n  start_ms: 1000\n  end_ms: 9000\n  words:\n  - text: 'あい '\n    start_ms: 1000\n  - text: うえ\n    start_ms: 3000\nplain: |\n  - text: no\n";
  const [byWord] = parseLyricsfile(yaml);
  assert.deepEqual(byWord!.glyphs.map((g) => g.ch).join(""), "あい うえ");
  assert.equal(byWord!.glyphs[3]!.start, 3);
  assert.ok(byWord!.end < 5, `ends at ${byWord!.end}`);
  const lrc = "[00:04.00] あいうえ\n[00:06.00] かきくけ\n[00:08.00]\n[00:12.00] さし";
  assert.deepEqual(parseLrc(lrc).map((l) => [l.start, l.end <= 8 || l.start === 12]), [[4, true], [6, true], [12, true]]);
  // A longer release of the song has other times: only lyrics of the backing's length are taken, word times first.
  const items = [{ duration: 200, syncedLyrics: lrc }, { duration: 181, syncedLyrics: lrc }, { duration: 182, hasWordSync: true, lyricsfile: yaml }];
  assert.deepEqual([pickLyrics(items, 180)?.words, pickLyrics(items, 199)?.words, pickLyrics(items, 90)], [true, false, undefined]);
  // A remix of the very length has other words: the song's own name goes first, also when the backing is a few seconds longer.
  const remix = [{ trackName: "ひとつ (Other Remix)", duration: 180, syncedLyrics: "[00:01.00] ちがう" }, { trackName: "ひとつ (feat. x)", duration: 176, syncedLyrics: lrc }];
  assert.equal(pickLyrics(remix, 180, "ひとつ")?.seconds, 176);
  assert.equal(pickLyrics([{ duration: 180, hasWordSync: true, lyricsfile: yaml, syncedLyrics: "[00:01.00] ちがう" }], 180)?.words, false);
  const cut = chorusOf({ from: 4.8, to: 8 }, parseLrc(lrc), 0)!;
  assert.deepEqual([cut.start, cut.lines.map((l) => l.start)], [0, [4, 6]]);
  assert.deepEqual(chorusOf({ from: 4, to: 8 }, parseLrc(lrc), 2)!.lines.map((l) => l.start), [6]);
  const long = parseLrc(`[00:01.00] ${"あ".repeat(12)} ${"い".repeat(9)}うう`)[0]!;
  assert.deepEqual(rowsOf({ ...long, phrases: [[0, "가"], [13, "나"], [22, "다"]] }).map((r) => [r.glyphs.length, r.hangul]), [[12, "가"], [11, "나 다"]]);
  // A row ends at a written space rather than, more evenly, inside a word; lines of a word each make one row, but not over a rest.
  const spaced = parseLrc(`[00:01.00] ${"あ".repeat(12)}いる ${"う".repeat(8)}`)[0]!;
  assert.deepEqual(rowsOf({ ...spaced, phrases: [[0, "가"], [12, "나"], [15, "다"]] }).map((r) => r.hangul), ["가 나", "다"]);
  const word = (text: string, start: number, hangul: string) => ({ start, end: start + 0.5, glyphs: [...text].map((ch) => ({ ch, start, end: start + 0.5 })), phrases: [[0, hangul]] as [number, string][] });
  const short = joinShort([word("次期", 1, "지키"), word("には", 1.6, "니와"), word("嘘", 2.2, "우소"), word("次", 5, "츠기")]);
  assert.deepEqual(short.map((l) => [l.glyphs.map((g) => g.ch).join(""), l.phrases]), [["次期には 嘘", [[0, "지키니와"], [5, "우소"]]], ["次", [[0, "츠기"]]]]);
  assert.equal(chooseTrack(["f/+4/x_offvocal_[Master].wav", "f/x_offvocal_[NoMaster].wav", "f/x_offvocal_[Master].wav"], ""), "f/x_offvocal_[Master].wav");
  assert.equal(chooseTrack(["a.wav", "b.wav"], ""), undefined);
  assert.deepEqual(shuffled([1, 2, 3, 4, 5], 7), shuffled([1, 2, 3, 4, 5], 7));

  const tone = join(dir, "tone.wav");
  execFileSync(ffBinary("ffmpeg")!, ["-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=12", tone]);
  const songs = [{ name: "시험", songs: concepts[0]!.songs.map((s) => ({ ...s, shift: 0 })) }];
  const got = await makeKaraoke(songs, { concept: "시험", seed: 1 }, { backing: async () => tone, lyrics: async () => [{ duration: 12, syncedLyrics: lrc }], timing: (_s, _f, _n, lines) => readLines(lines, {}), out: dir });
  assert.deepEqual([got.songs.length, got.skipped.length], [2, 0]);
  assert.ok(readFileSync(got.description, "utf8").includes("© 作者"));
  // The first row is four kana sung from 4s on over 1.8s: at 4.95s its first half is filled and its second is not. The second clip runs on its own clock.
  const share = async (at: number, color: string, x: number) => {
    const { result } = await imageMeasure({ source: got.video, op: "colors", at, region: { x, y: 290, width: 220, height: 126 }, tolerance: 40 });
    const near = (c: string) => [1, 3, 5].every((i) => Math.abs(parseInt(c.slice(i, i + 2), 16) - parseInt(color.slice(i, i + 2), 16)) < 40);
    return (result["palette"] as { color: string; share: number }[]).filter((p) => near(p.color)).reduce((n, p) => n + p.share, 0);
  };
  for (const from of [0, got.songs[1]!.at]) {
    const [left, right, before] = [await share(from + 4.95, "#FFA8FF", 262), await share(from + 4.95, "#FFA8FF", 520), await share(from + 3.6, "#FFA8FF", 262)];
    assert.ok(left > 0.08 && right < 0.02 && before < 0.02, `fill at ${from}: left ${left}, right ${right}, before ${before}`);
  }

  passed = true;
} finally {
  rmSync(dir, { recursive: true, force: true });
  await finish(passed);
}
