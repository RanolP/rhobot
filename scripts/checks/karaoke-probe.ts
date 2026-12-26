// Checks: how karaoke lyrics are read (kana, Hangul, phrases) and how heard times are put on them. Run alone: node scripts/checks/karaoke-probe.ts.
import assert from "node:assert/strict";
import { applyTiming, readLines, releasesOf } from "../../src/media/karaoke-timing.ts";
import { parseLrc } from "../../src/media/karaoke.ts";
import { finish } from "./fixture.ts";

let passed = false;
try {
  // Readings: は as a particle, kanji by the dictionary or by the note, a helping verb with its verb, and Korean spelling of っ and ん.
  const readOf = async (texts: string[], readings = {}) => (await readLines(texts.map((t) => parseLrc(`[00:01.00] ${t}`)[0]!), readings)).lines;
  const [r1, r2, r3] = await readOf(["僕は行って しまった", "君が欲しいの don't stop", "煩い本"], { 煩い: "うるさい" });
  assert.deepEqual([r1, r2, r3].map((r) => r!.phrases.map((p) => p[1]).join(" ")), ["보쿠와 잇테 시맛타", "키미가 호시이노 don't stop", "우루사이 혼"]);
  // 僕 is two morae: its share of a line is twice that of は.
  assert.deepEqual(r1!.units.slice(0, 2), [[0, 1, 2], [1, 2, 1]]);

  // Times by the voice: a heard line takes them, a rest inside it stays unfilled, and a line that was not heard moves by what the others were off.
  const two = parseLrc("[00:01.00] あい\n[00:03.00] うえ\n[00:05.00] おか");
  const units: [number, number, number][] = [[0, 1, 1], [1, 2, 1]];
  const heard = applyTiming(two, { moved: 2.6, lines: [{ units, phrases: [], times: [[3.5, 3.6], [5, 5.2]] }, { units, phrases: [], times: [[5.7, 5.8], [5.9, 6]] }, { units, phrases: [] }] });
  assert.deepEqual([heard.lines[0]!.glyphs.map((g) => g.start), heard.lines[0]!.glyphs[0]!.end < 4, heard.heard], [[3.5, 5], true, [true, true, false]]);
  assert.ok(Math.abs(heard.lines[2]!.start - 7.6) < 1e-6);
  const release = { trackId: 1, trackName: "ひとつ (feat. x)", artistName: "作者 & x", trackTimeMillis: 180_000, previewUrl: "u" };
  assert.deepEqual(releasesOf([{ ...release, trackId: 2, trackName: "ひとつ (Remix)" }, { ...release, trackId: 3, artistName: "他" }, release], { title: "ひとつ", artist: "作者" }, 182).map((t) => t.trackId), [1]);

  passed = true;
} finally {
  await finish(passed);
}
