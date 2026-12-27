// Checks: the karaoke pipeline's parsing and timing, and one real two-clip video whose fill is measured in the picture. Run alone: node scripts/checks/karaoke.ts.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chooseTrack, chorusOf, makeKaraoke, parseLrc, parseLyricsfile, parseSongs, pickLyrics, readingOf, rowsOf, shuffled } from "../../src/media/karaoke.ts";
import { whole } from "../../src/media/karaoke-film.ts";
import { placeOf } from "../../src/media/karaoke-picture.ts";
import { readScore } from "../../src/media/karaoke-score.ts";
import { smoothed } from "../../src/media/karaoke-guide.ts";
import { applyTiming, gapsOf, looseOf, readLines, strayOf, type Glyph, type Line, type Timing } from "../../src/media/karaoke-timing.ts";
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
  // What is sung again is on the screen again: of the same lyrics those that write it out, not a closer length that writes it once, nor longer ones with a translation.
  const once = { trackName: "ひとつ", duration: 180, syncedLyrics: "[00:01.00] きみの空はきれい\n[00:04.00] あいのように消える\n[00:08.00] また明日" };
  const again = { ...once, duration: 181, syncedLyrics: once.syncedLyrics.replace("消える", "（消える、消える）") };
  const translated = { ...once, syncedLyrics: once.syncedLyrics.replaceAll("\n", " 너의 하늘은 아름다워\n") };
  const second = pickLyrics([once, again, translated], 180, "ひとつ")!.lines[1]!.glyphs.map((g) => g.ch).join("");
  assert.equal(second, "あいのように 消える 消える");
  assert.deepEqual(parseLrc("[00:01.00] 永遠（トワ）の命\n[00:03.00] 空（ラララ）へ").map((l) => l.glyphs.map((g) => g.ch).join("")), ["永遠の命", "空 ラララ へ"]);
  assert.equal(pickLyrics([{ duration: 180, hasWordSync: true, lyricsfile: yaml, syncedLyrics: "[00:01.00] ちがう" }], 180)?.words, false);
  // Word times of a remix that shares three lines of four are not this song's.
  assert.equal(pickLyrics([{ duration: 180, hasWordSync: true, lyricsfile: yaml, syncedLyrics: "[00:01.00] あい\n[00:02.00] うえ\n[00:03.00] いう\n[00:04.00] ちがう" }], 180)?.words, false);
  // The name of a part of the song is not sung; it ends the line before it.
  assert.deepEqual(parseLrc("[00:01.00] あい\n[00:01.50] [Chorus]\n[00:09.00] うえ").map((l) => [l.glyphs.map((g) => g.ch).join(""), l.start, l.end <= 1.5]), [["あい", 1, true], ["うえ", 9, false]]);
  assert.deepEqual(parseLyricsfile("lines:\n- start_ms: 1\n  end_ms: 2\n  words:\n  - text: '[Verse '\n    start_ms: 1000\n  - text: 1]\n    start_ms: 1100\n"), []);
  assert.deepEqual(parseSongs("## 시험\n- 1-2 [x](https://youtu.be/aaaaaaaaaaa) y | 보컬 https://a.example/1 https://a.example/2")[0]!.songs[0]!.vocals, ["https://a.example/1", "https://a.example/2"]);
  const cut = chorusOf({ from: 4.8, to: 8 }, parseLrc(lrc), 0)!;
  assert.deepEqual([cut.start, cut.lines.map((l) => l.start)], [0, [4, 6]]);
  assert.deepEqual(chorusOf({ from: 4, to: 8 }, parseLrc(lrc), 2)!.lines.map((l) => l.start), [6]);
  // Regression caught: a chorus stopped with its last word, or began at its second line, and nothing said so.
  const [whole4] = [chorusOf({ from: 4, to: 5.5 }, parseLrc("[00:01.00] あい\n[00:04.00] うえ\n[00:06.00] おか\n[00:08.00]"), 0)!];
  assert.ok(whole4.start + whole4.seconds - whole4.lines.at(-1)!.end >= 2.5);
  assert.deepEqual(whole4.beside.map((b) => b.replace(/ \(.*/, "")), ["before: あい", "after: おか"]);
  const long = parseLrc(`[00:01.00] ${"あ".repeat(12)} ${"い".repeat(9)}うう`)[0]!;
  const said = (hangul: string): Glyph[] => [...hangul].map((ch) => ({ ch, start: 0, end: 0 }));
  const text = (glyphs: Glyph[]) => glyphs.map((g) => g.ch).join("");
  const shown = (lines: Line[]) => rowsOf(lines).map((r) => ({ sung: r.map((w) => text(w.glyphs)).join(""), read: r.map((w) => text(w.hangul)).join(" ") }));
  assert.deepEqual(shown([{ ...long, phrases: [[0, said("가")], [13, said("나")], [22, said("다")]] }]).map((r) => [r.sung.length, r.read]), [[12, "가"], [11, "나 다"]]);
  // Sung on without a rest, a row ends at a written space rather than, more evenly, inside a word.
  const spaced = parseLrc(`[00:01.00] ${"あ".repeat(12)}いる ${"う".repeat(8)}`)[0]!;
  assert.deepEqual(shown([{ ...spaced, phrases: [[0, said("가")], [12, said("나")], [15, said("다")]] }]).map((r) => r.read), ["가 나", "다"]);
  // Where a reading is wider than its characters, it and its neighbour make room for each other, and the first stays clear of the count at its left.
  const pair = (hangul: string) => readingOf([{ glyphs: said("ああ"), hangul: said(hangul) }, { glyphs: said("い"), hangul: said("나") }], 126);
  assert.deepEqual(pair("가가"), { px: 60, off: [0, 0] });
  const { px: small, off } = pair("가가가가가가가가");
  assert.ok(126 + off[0]! - 0.92 * 4 * small >= -11 && off[1]! > 0 && 189 + 31.5 + off[1]! - off[0]! >= (0.92 * 4.5 + 0.35) * small - 2, `the words stand ${off.join(" ")} off at ${small}px`);
  // Rests cut the rows, not the lines the lyrics are written in: lines sung on make one row, and a line with a rest in it makes two.
  const word = (ch: string, start: number, hangul: string, end = start + 0.5): Line => ({ start, end, glyphs: [...ch].map((c) => ({ ch: c, start, end })), phrases: [[0, said(hangul)]] });
  assert.deepEqual(shown([word("次期", 1, "지키"), word("には", 1.6, "니와"), word("嘘", 2.2, "우소"), word("次", 5, "츠기")]).map((r) => [r.sung, r.read]),[["次期には 嘘", "지키니와 우소"], ["次", "츠기"]]);
  const [head, tail] = [word("ああああ ", 1, "가", 2), word("いいいい", 2.5, "나", 3.5)];
  assert.deepEqual(shown([{ start: 1, end: 3.5, glyphs: [...head.glyphs, ...tail.glyphs], phrases: [[0, said("가")], [5, said("나")]] }]).map((r) => r.read), ["가", "나"]);
  assert.equal(chooseTrack(["f/+4/x_offvocal_[Master].wav", "f/x_offvocal_[NoMaster].wav", "f/x_offvocal_[Master].wav"], ""), "f/x_offvocal_[Master].wav");
  assert.equal(chooseTrack(["a.wav", "b.wav"], ""), undefined);
  assert.deepEqual(shuffled([1, 2, 3, 4, 5], 7), shuffled([1, 2, 3, 4, 5], 7));

  // A second voice of the tuning file sings the answer (きえる) while the first still holds its last note: its notes time those words and are played too. Without it they are named.
  const blicks = (seconds: number) => seconds * 2 * 705_600_000;
  const track = (sung: [number, string | string[]][], blickOffset = 0) => ({ mainRef: { groupID: "m", blickOffset }, mainGroup: { uuid: "m", notes: sung.flatMap(([at, said]) => [...said].map((lyrics, i) => ({ onset: blicks(at + i * 0.5), duration: blicks(i === said.length - 1 ? 1 : 0.5), pitch: 60 + i, lyrics }))) }, groups: [] });
  const voices = [track([[1, "はなさく"], [5, "まいおちる"], [9, "そらのいろ"], [13, "きみとあるく"]]), track([[0, "きえる"]], blicks(16))];
  const scoreOf = (tracks: typeof voices, want?: string) => readScore(Buffer.from(`${JSON.stringify({ time: { tempo: [{ position: 0, bpm: 120 }] }, library: [], tracks })}\0`), want);
  const answered = parseLrc("[00:01.00] はなさく\n[00:05.00] まいおちる\n[00:09.00] そらのいろ\n[00:13.00] きみとあるく きえる\n[00:18.00]");
  const [duet, solo] = [await readLines(answered, {}, scoreOf(voices)), await readLines(answered, {}, scoreOf(voices.slice(0, 1)))];
  assert.deepEqual([gapsOf(answered[3]!, duet.lines[3]!).length, gapsOf(answered[3]!, solo.lines[3]!).map((g) => /^"(.+?)"/.exec(g)![1])], [0, ["きえる"]]);
  assert.deepEqual(duet.lines[3]!.times!.slice(-3).map((t) => Math.round(t![0] * 10) / 10), [16, 16.5, 17]);
  assert.deepEqual(duet.melody!.filter((n) => n[0] > 15.9).map((n) => n[2]), [60, 61, 62]);
  // One voice of another file, whose clock runs 3s later, says English over the held last note.
  const foreign = scoreOf([voices[0]!, track([[19, ["ma", "i", "go"]]])], "목소리2-3초");
  const called = await readLines(parseLrc("[00:01.00] はなさく\n[00:05.00] まいおちる\n[00:09.00] そらのいろ\n[00:13.00] きみとあるく My God\n[00:18.00]"), {}, [...scoreOf(voices.slice(0, 1)), ...foreign]);
  assert.deepEqual(called.lines[3]!.times!.slice(-2).map((t) => t && Math.round(t[0] * 10) / 10), [16, 17]);
  assert.throws(() => scoreOf(voices, "목소리3"), /2 voices/);
  // Regressions caught: a little word sung on the last note of the one before (look at: ru ke) and a cry of another voice that sets in with a line's last sound had no time;
  // a line the file leaves out took the next one's notes; an echo was laid on the words it echoes.
  const sungAt = async (written: string, ...more: [number, string | string[]][][]) => {
    const three: [number, string][] = [[1, "はなさく"], [5, "まいおちる"], [9, "ゆきのひ"]];
    const read = await readLines(parseLrc(`[00:01.00] はなさく\n[00:05.00] まいおちる\n[00:09.00] ゆきのひ\n${written}\n[00:19.00]`), {}, scoreOf([track([...three, ...more[0]!]), ...more.slice(1).map((m) => track(m))]));
    return read.lines.slice(3).map((l) => l.times?.map((t) => t && Math.round(t[0] * 10) / 10));
  };
  assert.deepEqual(await sungAt("[00:13.00] Look at me", [[13, ["る", "け", "み"]]]), [[13, 13.5, 14]]);
  assert.deepEqual((await sungAt("[00:13.00] きみと Ah", [[13, "きみと"]], [[14, "あ"]]))[0]!.at(-1), 14);
  // The tuner sings あ as お.
  assert.deepEqual(await sungAt("[00:13.00] またあお", [[13, "またおお"]]), [[13, 13.5, 14, 14.5]]);
  assert.deepEqual((await sungAt("[00:12.00] そらのうみ\n[00:13.00] そらのはて", [[13, "そらのはて"]])).map((t) => t?.[0]), [undefined, 13]);
  assert.deepEqual((await sungAt("[00:13.00] うたえば\n[00:14.00] うたえば", [[13, "うたえば"]], [[14, "うたえば"]])).map((t) => t?.[0]), [13, 14]);

  // Regression caught: the last sound of a line dropped to another pitch for half a syllable (ほ, ど, お), and the melody sang a syllable that is not there. One as long as the others is played.
  const falling = async (tail: number) => {
    const file = `bpm: 120\ntempos:\n- position: 0\n  bpm: 120\ntracks:\nvoice_parts:\n- duration: 960\n  track_no: 0\n  position: 0\n  notes:\n${[[960, 480, 60, "は"], [1440, 480, 62, "な"], [1920, 480, 64, "さ"], [2400, 480, 65, "く"], [4800, 480, 60, "ま"], [5280, 480, 62, "い"], [5760, 480, 64, "お"], [6240, 480, 65, "ち"], [8640, 480, 60, "か"], [9120, 480, 62, "わ"], [9600, 480, 79, "ほ"], [10080, 480, 78, "ど"], [10560, tail, 76, "お"]].map(([p, d, n, y]) => `  - position: ${p}\n    duration: ${d}\n    tone: ${n}\n    lyric: ${y}\n`).join("")}`;
    const read = parseLrc("[00:01.00] はなさく\n[00:05.00] まいおち\n[00:09.00] かわほど\n[00:14.00]");
    const timing = await readLines(read, {}, readScore(Buffer.from(file)));
    return smoothed(timing.melody!, applyTiming(read, timing).slight).slice(8).map((n) => [n[2], Math.round((n[1] - n[0]) * 100) / 100]);
  };
  assert.deepEqual(await falling(240), [[60, 0.5], [62, 0.5], [79, 0.5], [78, 0.75]]);
  assert.deepEqual((await falling(480)).slice(2), [[79, 0.5], [78, 0.5], [76, 0.5]]);
  assert.equal(parseSongs("## 시험\n- 1-2 [x](https://youtu.be/aaaaaaaaaaa) 黒うさ | 작곡 흑토끼P")[0]!.songs[0]!.maker, "흑토끼P");

  // OpenUtau on Windows ends its lines with CRLF: the tempo is the one listed, not the 120 every file begins with.
  const openUtau = "bpm: 120\nresolution: 480\ntempos:\n- position: 0\n  bpm: 240\ntracks:\n- singer: x\nvoice_parts:\n- duration: 960\n  track_no: 0\n  position: 480\n  notes:\n  - position: 0\n    duration: 480\n    tone: 60\n    lyric: か\n";
  for (const text of [openUtau, openUtau.replaceAll("\n", "\r\n")]) assert.deepEqual(readScore(Buffer.from(text)), [[[0.25, 0.5, "か", 60]]]);

  // VOCALOID's older files: 120 and, from the second quarter on, 60 bpm; a part that begins a quarter in; text cut inside a character.
  const want = [[[0.5, 1.5, "か", 60], [1.5, 2.5, "さ", 62]]];
  const note4 = (t: number, n: number, y: string) => `<note><t>${t}</t><dur>480</dur><n>${n}</n><v>64</v><y><![CDATA[${y}]]></y><p>k a</p></note>`;
  assert.deepEqual(readScore(Buffer.from(`<?xml version="1.0"?>\n<vsq4 xmlns="x"><masterTrack><tempo><t>0</t><v>12000</v></tempo><tempo><t>480</t><v>6000</v></tempo></masterTrack><vsTrack><tNo>0</tNo><vsPart><t>480</t><singer><t>0</t></singer>${note4(0, 60, "か")}\n${note4(480, 62, "さ")}</vsPart></vsTrack></vsq4>`)), want);
  const note3 = '<note><posTick>0</posTick><durTick>480</durTick><noteNum>60</noteNum><velocity>64</velocity><lyric><![CDATA[か]]></lyric></note>';
  assert.deepEqual(readScore(Buffer.from(`<vsq3 xmlns="x"><masterTrack><tempo><posTick>0</posTick><bpm>12000</bpm></tempo><tempo><posTick>480</posTick><bpm>6000</bpm></tempo></masterTrack><vsTrack><vsTrackNo>0</vsTrackNo><musicalPart><posTick>480</posTick>${note3}</musicalPart></vsTrack></vsq3>`)), [[want[0]![0]]]);
  const chunk = (events: Buffer[]) => {
    const body = Buffer.concat(events);
    const head = Buffer.from("MTrk0000");
    head.writeUInt32BE(body.length, 4);
    return Buffer.concat([head, body]);
  };
  const meta = (delta: number[], type: number, data: Buffer) => Buffer.concat([Buffer.from([...delta, 0xff, type, data.length]), data]);
  const [ka, sa] = [Buffer.from([0x82, 0xa9]), Buffer.from([0x82, 0xb3])];
  const ini = Buffer.concat([Buffer.from("[Common]\nName=v\n[EventList]\n0=ID#0000\n480=ID#0001\n960=ID#0002\n1440=EOS\n[ID#0000]\nType=Singer\n[ID#0001]\nType=Anote\nLength=480\nNote#=60\nLyricHandle=h#0001\n[ID#0002]\nType=Anote\nLength=480\nNote#=62\nLyricHandle=h#0002\n[h#0001]\nL0=\""), ka, Buffer.from("\",\"k a\",1.0,64,0\n[h#0002]\nL0=\""), sa, Buffer.from("\",\"s a\",1.0,64,0\n")]);
  const cutAt = ini.indexOf(ka) + 1;
  const texts = [ini.subarray(0, 100), ini.subarray(100, 200), ini.subarray(200, cutAt), ini.subarray(cutAt)].map((piece, i) => meta([0], 1, Buffer.concat([Buffer.from(`DM:000${i}:`), piece])));
  assert.deepEqual(readScore(Buffer.concat([
    Buffer.from([0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 1, 0, 2, 1, 0xe0]),
    chunk([meta([0], 0x51, Buffer.from([0x07, 0xa1, 0x20])), meta([0x83, 0x60], 0x51, Buffer.from([0x0f, 0x42, 0x40])), meta([0], 0x2f, Buffer.alloc(0))]),
    chunk([...texts, Buffer.from([0, 0xb0, 0x63, 0, 10, 0x62, 0]), meta([0], 0x2f, Buffer.alloc(0))]),
  ])), want);
  assert.equal(parseSongs("## 시험\n- 1-2 [x](https://youtu.be/aaaaaaaaaaa) y | 가사 123")[0]!.songs[0]!.lyrics, 123);

  const tone = join(dir, "tone.wav");
  execFileSync(ffBinary("ffmpeg")!, ["-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=12", tone]);
  const songs = [{ name: "시험", songs: concepts[0]!.songs.map((s) => ({ ...s, shift: 0 })) }];
  /** The lines read and heard: every mora takes 0.45s, but for the lines left out. */
  const heard = async (lines: readonly Line[], deaf: number[] = []): Promise<Timing> => {
    const read = await readLines(lines, {});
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
  assert.deepEqual(parseSongs("## 가\n- 4-9 [あ](https://youtu.be/aaaaaaaaaaa) 作者 | 시각 Oh my God=48.3-49.1, かき=50-51 | 보류 가사 없음")[0]!.songs[0], { id: "aaaaaaaaaaa", title: "あ", artist: "作者", from: 4, to: 9, given: [["Oh my God", 48.3, 49.1], ["かき", 50, 51]], held: "가사 없음" });
  // A tuning file is placed when the band's sounds confirm it, in every part of the song.
  const placed = (band: number, quarters: number[], pairs: [number, number, number] = [60, 55, 0]) => looseOf({ lines: [], tuned: { pairs, band: [0, band], quarters } }) === undefined;
  // Regression caught: a preview with hardly any singing left the file a beat off, and the band's beat alone was taken for a proof.
  assert.equal(placed(2.7, [0, 0, 0, 0], [6, 3, 0]), false);
  assert.deepEqual([placed(1.3, [0, 0.02, 0, 0]),placed(0.05, []), placed(2, [0, 0, 0.09, 0]), looseOf({ lines: [], tuned: { by: "written times" } }) === undefined], [true, false, false, false]);
  // Regression caught: a 밀기 measured against another tuning file's first note ran the words 0.22s late, between the beats, and was taken as checked.
  const strays = (shift: number) => strayOf({ lines: [], tuned: { band: [-1.073, 1.3], fits: [0, 0.45, 0.59, 0.735, 0.89] } }, shift);
  assert.deepEqual([strays(0), strays(0.59), strays(0.6)], [undefined, undefined, undefined]);
  assert.match(strays(0.815) ?? "", /0\.815 .*0\.59, 0\.735, 0\.89/);

  songs[0]!.songs[1]!.given = [["かきくけ", 6, 7.8]];
  const got = await makeKaraoke(songs, { concept: "시험", seed: 1 }, { ...deaf, timing: async (s, _f, _n, lines) => ({ ...(await heard(lines, s.given ? [1] : [])), melody: [[2, 3, 81], [4.2, 4.8, 81], [4.7, 5.4, 81]] }) });
  assert.deepEqual([got.songs.length, got.left_out.length, got.songs.map((s) => s.timing).sort()], [2, 0, ["of 2 lines 0 by the tuning file, 1 by the voice, 1 by the note", "of 2 lines 0 by the tuning file, 2 by the voice, 0 by the note"]]);
  assert.ok(readFileSync(got.description, "utf8").includes("© 作者"));
  // The first row is four kana sung from 4s on over 1.8s: at 4.95s its first half is filled and its second is not. The second clip runs on its own clock.
  const share = async (at: number, color: string, x: number, region = { y: 290, width: 220, height: 126 }) => {
    const { result } = await imageMeasure({ source: got.video, op: "colors", at, region: { x, ...region }, tolerance: 40 });
    const near = (c: string) => [1, 3, 5].every((i) => Math.abs(parseInt(c.slice(i, i + 2), 16) - parseInt(color.slice(i, i + 2), 16)) < 40);
    return (result["palette"] as { color: string; share: number }[]).filter((p) => near(p.color)).reduce((n, p) => n + p.share, 0);
  };
  for (const from of [0, got.songs[1]!.at]) {
    const [left, right, before] = [await share(from + 4.95, "#FFA8FF", 262), await share(from + 4.95, "#FFA8FF", 520), await share(from + 3.6, "#FFA8FF", 262)];
    assert.ok(left > 0.08 && right < 0.02 && before < 0.02, `fill at ${from}: left ${left}, right ${right}, before ${before}`);
    // The Hangul stands in one piece under the middle of its word, not letter by letter under あ and え, and is filled along: 아이 by now, 우에 not yet.
    const read = { y: 440, width: 100, height: 70 };
    const [said, unsaid] = [await share(from + 4.95, "#FFA8FF", 394, read), await share(from + 4.95, "#FFA8FF", 522, read)];
    assert.ok(said > 0.08 && unsaid < 0.02, `Hangul at ${from}: left ${said}, right ${unsaid}`);
    const [whole, beside] = [await share(from + 4.95, "#FFFFFF", 522, read), await share(from + 4.95, "#FFA8FF", 262, read)];
    assert.ok(whole > 0.08 && beside < 0.02, `the word's Hangul at ${from}: in the middle ${whole}, at its left edge ${beside}`);
  }
  // Songs run into each other: where one takes over from the other the sound does not fall away, and its picture lies half over the last one's.
  const joint = got.songs[1]!.at;
  const level = (at: number) => Number(/mean_volume: (-?[\d.]+)/.exec(spawnSync(ffBinary("ffmpeg")!, ["-ss", String(at), "-t", "0.2", "-i", got.video, "-vn", "-af", "volumedetect", "-f", "null", "-"], { encoding: "utf8" }).stderr)?.[1]);
  const levels = [level(joint - 1), ...[0.2, 0.6, 1, 1.4, 1.8].map((s) => level(joint + s))];
  assert.ok(Math.min(...levels.slice(1)) > levels[0]! - 2, `the sound over the change: ${levels.join(" ")}`);
  const pixels = (at: number) => spawnSync(ffBinary("ffmpeg")!, ["-loglevel", "error", "-ss", String(at), "-i", got.video, "-frames:v", "1", "-vf", "scale=192:108", "-pix_fmt", "gray", "-f", "rawvideo", "-"], { maxBuffer: 1e8 }).stdout;
  const [ended, halfway, begun] = [pixels(joint + 0.4), pixels(joint + 1.1), pixels(joint + 1.7)];
  const apart = (a: Buffer, b: Buffer) => a.reduce((n, v, k) => n + Math.abs(v - b[k]!), 0) / a.length;
  assert.ok(apart(ended, begun) > 5 && [ended, begun].every((x) => Math.abs(apart(halfway, x) / apart(ended, begun) - 0.5) < 0.15), `the picture halfway is ${apart(halfway, ended)} and ${apart(halfway, begun)} off its ends, which are ${apart(ended, begun)} apart`);

  // A kanji sung on several notes, some long and some short, is filled a little further every tenth of a second, never back; what a singer of two sings alone has that singer's colour.
  const parts = [{ name: "가", color: "#FFD24A" }, { name: "나", color: "#6CC4FF" }];
  // Behind it runs the song's own video, here grey and from its sixth second on white, darkened: the backing began a second after it, so that is the clip's fifth.
  const clip = join(dir, "clip.mp4");
  execFileSync(ffBinary("ffmpeg")!, ["-loglevel", "error", "-f", "lavfi", "-i", "color=gray:s=320x240:r=25:d=6,format=yuv420p", "-f", "lavfi", "-i", "color=white:s=320x240:r=25:d=8,format=yuv420p", "-f", "lavfi", "-i", "anoisesrc=d=60:a=0.3:seed=3,volume='if(lt(mod(t\\,1.7)\\,0.1)+lt(mod(t*t/9\\,2.3)\\,0.2)\\,1\\,0.02)':eval=frame", "-filter_complex", "[0:v][1:v]concat,pad=426:240:(ow-iw)/2:0[v]", "-map", "[v]", "-map", "2:a", clip]);
  const later = join(dir, "later.wav");
  execFileSync(ffBinary("ffmpeg")!, ["-loglevel", "error", "-i", clip, "-vn", "-af", "adelay=2500:all=1", later]);
  const place = await placeOf(clip, later);
  assert.ok(Math.abs(place.later - 2.5) < 0.03 && place.alike > 0.8 && place.next < 0.5, `the video's place: ${JSON.stringify(place)}`);
  const two = await makeKaraoke([{ name: "둘", songs: [{ ...songs[0]!.songs[0]!, parts }] }], { concept: "둘", seed: 1 }, {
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

  // A picture that Chrome left letters out of, in a strip through the filled row, is not taken for a whole one. Ground 40, outline 24, letter 200 and, filled, 150.
  const still = (strip: number) => {
    const luma = Buffer.alloc(1920 * 280, 40);
    for (const [top, ink] of [[0, 200], [140, 150]] as const) for (let y = 20; y < 120; y++) {
      if (top === 140 && y < 20 + strip) continue;
      for (let x = 100; x < 200; x++) luma[(top + y) * 1920 + x] = x < 110 || x >= 190 || y < 30 || y >= 110 ? 24 : ink;
    }
    return whole({ height: 280, planes: [luma, luma, luma, Buffer.alloc(luma.length, 255)] }, [{ h: 140, plainY: 0, sheetY: 140 }], [[90, 210]]);
  };
  assert.deepEqual([still(0), still(50)], [true, false]);

  // The melody (880 Hz) sounds under the band (440 Hz), but not what the file sings before the first word.
  assert.equal(got.songs[0]!.guide, "2 notes");
  const loud = (at: number) => Number(/max_volume: (-?[\d.]+)/.exec(spawnSync(ffBinary("ffmpeg")!, ["-ss", String(at), "-t", "0.4", "-i", got.video, "-vn", "-af", "bandpass=f=880:width_type=h:w=60,bandpass=f=880:width_type=h:w=60,volumedetect", "-f", "null", "-"], { encoding: "utf8" }).stderr)?.[1]);
  const [with_, without, early] = [loud(4.3), loud(6.5), loud(2.3)];
  assert.ok(with_ > without + 4 && with_ < -14 && early < with_ - 4, `melody ${with_}, without ${without}, before the words ${early}`);

  passed = true;
} finally {
  rmSync(dir, { recursive: true, force: true });
  await finish(passed);
}
