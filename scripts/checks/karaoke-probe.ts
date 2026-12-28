// Checks: how karaoke lyrics are read (kana, Hangul, phrases) and how heard times are put on them. Run alone: node scripts/checks/karaoke-probe.ts.
import assert from "node:assert/strict";
import { readScore, type Note } from "../../src/media/karaoke-score.ts";
import type { Line } from "../../src/media/karaoke-lines.ts";
import { applyTiming, readLines as readAlone, releasesOf } from "../../src/media/karaoke-timing.ts";
import { parseLrc } from "../../src/media/karaoke-lyrics.ts";
import { near, row } from "../check-cut.ts";
import { heard, READ } from "../check-karaoke.ts";
import { finish, together } from "../check-light.ts";
import { readLines } from "../check-lyrics.ts";

let passed = false;
try {
  // Readings: は as a particle, kanji by the dictionary or by the note, a helping verb with its verb, and Korean spelling of っ and ん.
  const readOf = async (texts: string[], readings = {}, read = readLines) => (await read(texts.map((t) => parseLrc(`[00:01.00] ${t}`)[0]!), readings)).lines;
  const hangulOf = (line: Line) => line.phrases!.map((p) => p[1].map((g) => g.ch).join("")).join(" ");
  const note = (length: number, lyric: string, more = "") => `[#0001]\r\nLength=${length}\r\nLyric=${lyric}\r\nNoteNum=60\r\n${more}`;
  const sungFrom = (at: number, notes: [string, number][]) => { let t = at; return notes.map(([l, n]): Note => [t, (t += n), l, 60]); };
  // The first reading starts Python as a video does, the others share one (check-lyrics.ts): side by side.
  await together(async () => {
  const texts = ["僕は行ってしまった", "君が欲しいの don't stop", "煩い本", "とり憑かれて仕舞いたい", "千切れてく", "風強すぎて", "みたらそしたら", "君としたい"];
  const [r1, r2, r3, r4, r5, r6, r7, r8, ...songs] = await readOf([...texts, ...Object.keys(READ)], { 煩い: "うるさい" }, readAlone);
  // The checks of whole videos take these as read.
  assert.deepEqual(songs, Object.values(READ));
  const plain = parseLrc("[00:02.60] あいうえ\n[00:04.60] かきくけ\n[00:10.60] さし");
  const voiced = heard(plain);
  assert.deepEqual(near(applyTiming(plain, { ...voiced, lines: voiced.lines.map((l, i) => (i === 1 ? { ...l, voices: [1, 1, 1, 1] } : l)) }).lines), near([row("あいうえ", 2.6), row("かきくけ", 4.6, 1), row("さし", 10.6)]));
  // A character on several notes: karaoke-backdrop.ts fills one like it.
  assert.deepEqual(near(applyTiming(parseLrc("[00:04.00] 脆"), { lines: [{ units: [[0, 1, 4]], phrases: [], by: "score", times: [[4, 5.6, [4, 4.2, 5, 5.3]]], voices: [0] }] }).lines), [{ start: 4, end: 5.6, glyphs: [{ ch: "脆", start: 4, end: 5.6, voice: 0, via: [[4.2, 0.25], [5, 0.5], [5.3, 0.75]] }], phrases: [] }]);
  assert.deepEqual(applyTiming(texts.map((t) => parseLrc(`[00:01.00] ${t}`)[0]!), { lines: [r1!, r2!, r3!, r4!, r5!, r6!, r7!, r8!] }).lines.map(hangulOf), ["보쿠와 잇테 시맛타", "키미가 호시이노 don't stop", "우루사이 혼", "토리츠카레테 시마이타이", "치기레테쿠", "카제 츠요스기테", "미타라 소시타라", "키미토 시타이"]);
  // Kanji carry their reading, kana do not.
  assert.deepEqual(r4!.ruby, [[2, 3, "つ"], [6, 8, "しま"]]);
  // 僕 is two morae: its share of a line is twice that of は.
  assert.deepEqual(r1!.units.slice(0, 2), [[0, 1, 2], [1, 2, 1]]);
  }, async () => {
  // The reading is filled along: each kana over a kanji and each Hangul syllable on its own note, one closed by っ until that has been sung.
  const [kimi] = parseLrc("[00:01.00] 君って");
  const filled = applyTiming([kimi!], { lines: [{ ...(await readOf(["君って"]))[0]!, by: "score", times: [[2, 4, [2, 3.5]], null, [4.6, 5, [4.6]]] }] }).lines[0]!;
  const of = (glyphs: { ch: string; start: number; end: number }[]) => glyphs.map((g) => [g.ch, Math.round(g.start * 10) / 10, Math.round(g.end * 10) / 10]);
  assert.deepEqual([of(filled.glyphs[0]!.ruby!.kana), filled.glyphs[0]!.via, of(filled.phrases![0]![1])], [[["き", 2, 3.5], ["み", 3.5, 4]], [[3.5, 0.5]], [["키", 2, 3.5], ["밋", 3.5, 4.6], ["테", 4.6, 5]]]);
  }, async () => {
  // Times by the voice: a heard line takes them, a rest inside it stays unfilled, and a line that was not heard moves by what the others were off.
  const two = parseLrc("[00:01.00] あい\n[00:03.00] うえ\n[00:05.00] おか");
  const units: [number, number, number][] = [[0, 1, 1], [1, 2, 1]];
  const heard = applyTiming(two, { moved: 2.6, lines: [{ units, phrases: [], times: [[3.5, 3.6], [5, 5.2]] }, { units, phrases: [], times: [[5.7, 5.8], [5.9, 6]] }, { units, phrases: [] }] });
  assert.deepEqual([heard.lines[0]!.glyphs.map((g) => g.start), heard.lines[0]!.glyphs[0]!.end < 4], [[3.5, 5], true]);
  assert.ok(Math.abs(heard.lines[2]!.start - 7.6) < 1e-6);
  const release = { trackId: 1, trackName: "ひとつ (feat. x)", artistName: "作者 & x", trackTimeMillis: 180_000, previewUrl: "u" };
  assert.deepEqual(releasesOf([{ ...release, trackId: 2, trackName: "ひとつ (Remix)" }, { ...release, trackId: 3, artistName: "他" }, release], { title: "ひとつ", artist: "作者" }, 182).map((t) => t.trackId), [1]);

  // A tuning file: its tempo changes, its last-token lyrics, romaji or kana, held vowels.
  const [sung] = readScore(Buffer.from(`[#SETTING]\r\nTempo=120\r\n${note(960, "R")}${note(480, "a i")}${note(480, "ka", "Tempo=60\r\n")}[#TRACKEND]`));
  assert.deepEqual(sung, [[1, 1.5, "a i", 60], [1.5, 2.5, "ka", 60]]);
  const [open] = readScore(Buffer.from("bpm: 100\ntempos:\n- position: 0\n  bpm: 120\nvoice_parts:\n- duration: 960\n  name: a\n  track_no: 0\n  position: 480\n  notes:\n  - position: 0\n    duration: 480\n    tone: 60\n    lyric: あ\n    pitch:\n      data: []\n  - position: 480\n    duration: 480\n    tone: 60\n    lyric: +~\n"));
  assert.deepEqual(open, [[0.5, 1, "あ", 60], [1, 1.5, "+~", 60]]);
  assert.throws(() => readScore(Buffer.from("<html>")), /not UST/);
  // A zip made on a Japanese Windows names its files in Shift_JIS: one of two is chosen by its name (メイン, ハモ).
  const stored = [["8381834383932e757374", "ka"], ["836e83822e757374", "sa"]].map(([hex, lyric]) => ({ name: Buffer.from(hex!, "hex"), data: Buffer.from(`[#SETTING]\r\nTempo=120\r\n${note(480, lyric!)}[#TRACKEND]`) }));
  const [files, index]: Buffer[][] = [[], []];
  let offset = 0;
  for (const { name, data } of stored) {
    const [local, central] = [Buffer.alloc(30), Buffer.alloc(46)];
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(name.length, 26);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt32LE(data.length, 20); central.writeUInt16LE(name.length, 28); central.writeUInt32LE(offset, 42);
    files!.push(local, name, data); index!.push(central, name);
    offset += 30 + name.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(2, 10); end.writeUInt32LE(offset, 16);
  assert.equal(readScore(Buffer.concat([...files!, ...index!, end]), "メイン")[0]![0]![2], "ka");
  }, async () => {
  // Lyrics laid on the notes: each line's words take their notes' times, whatever the written times are within a line, and what is sung otherwise than read is told.
  const words = parseLrc("[00:01.00] 僕の空\n[00:04.00] 永遠に空を見るの\n[00:07.00] 君の声\n[00:10.00] 夜の雨");
  const tuned = [["bo", 11], ["ku", 11.2], ["no", 11.5], ["so", 12], ["ra", 12.3], ["to", 14], ["wa", 14.4], ["ni", 14.9], ["so", 15], ["ra", 15.2], ["o", 15.4], ["mi", 15.6], ["ru", 15.8], ["no", 16], ["ki", 17], ["mi", 17.1], ["-", 17.3], ["no", 17.9], ["ko", 18.2], ["e", 18.5], ["yo", 20], ["ru", 20.3], ["no", 20.6], ["a", 21], ["me", 21.3]].map(([l, at], i, all): Note => [at as number, Math.min((at as number) + 0.4, (all[i + 1]?.[1] as number) ?? 99), l as string, 60 + (i % 5)]);
  const { lines: laid, melody } = await readLines(words, { 永遠: "えいえん" }, [tuned, [[10.9, 11.1, "a", 72], [13, 13.4, "a", 72], [13.5, 13.6, "br", 72]]]);
  // The melody to play is the main voice's, in the lyrics' time; a second voice comes in only where that one rests, and a breath never.
  assert.deepEqual([melody!.length, melody![0]!.map((x) => Math.round(x * 10) / 10), melody!.filter((n) => n[2] === 72).map((n) => Math.round(n[0]))], [26, [1, 1.2, 60], [3]]);
  assert.deepEqual([laid[0]!.times!.map((t) => Math.round(t![0] * 10) / 10), laid[2]!.times!.map((t) => Math.round(t![0] * 10) / 10)], [[1, 1.5, 2], [7, 7.9, 8.2]]);
  assert.deepEqual([laid[1]!.odd, laid[1]!.ruby![0]], [[], [0, 2, "とわ"]]);
  }, async () => {
  // The notes come first, before the dictionary and the readings given: any kanji is read as they sing it, also one no list knows (刃金 as つるぎ), two read apart may be one word to them (何時), and a sound they only leave out, hold or bend (bu as mu) stays as read.
  const good = parseLrc("[00:01.00] 天気は良いのに\n[00:04.00] 永遠に空を見るの\n[00:07.00] 良い夜の雨\n[00:10.00] 君の刃金を見る\n[00:13.00] 僕の見る宇宙\n[00:16.00] 遠い東京の空\n[00:19.00] 何時か無頼の夢");
  const goodNotes = ["te n ki wa i i no ni", "to wa ni so ra o mi ru no", "yo i yo ru no a me", "ki mi no tsu ru gi o mi ru", "bo ku no mi ru ho shi", "to o i to kyo no so ra", "i tsu ka mu ra i no yu me"].flatMap((l, i) => l.split(" ").map((s, k): Note => [11 + 3 * i + 0.2 * k, 11.2 + 3 * i + 0.2 * k, s, 60]));
  assert.deepEqual(applyTiming(good, await readLines(good, { 永遠: "えいえん" }, [goodNotes])).lines.map(hangulOf), ["테은키와 이이노니", "토와니 소라오 미루노", "요이 요루노 아메", "키미노 츠루기오 미루", "보쿠노 미루 호시", "토오이 토쿄노 소라", "이츠카 부라이노 유메"]);
  }, async () => {
  // The second half of a long vowel without a note is written only where its note is long enough to hold it.
  const long = parseLrc("[00:01.00] 消耗品なんて\n[00:04.00] 僕の空\n[00:07.00] 消耗品なんて");
  const longNotes = ([["sho", 0.2], ["mo", 0.2], ["hi", 0.2], ["n", 0.1], ["na", 0.2], ["n", 0.1], ["te", 0.2]] as [string, number][]);
  const held = [...sungFrom(11, longNotes), ...sungFrom(14, [["bo", 0.2], ["ku", 0.2], ["no", 0.2], ["so", 0.2], ["ra", 0.2]]), ...sungFrom(17, longNotes.map(([l, n]) => [l, l === "sho" || l === "mo" ? 0.5 : n]))];
  assert.deepEqual(applyTiming(long, await readLines(long, {}, [held])).lines.map(hangulOf), ["쇼모힌난테", "보쿠노 소라", "쇼우모우힌난테"]);
  }, async () => {
  // A vowel that goes on to another full note is written again there, and っ closes that one; a quick turn, a note cut in two at one pitch and the next line's first word are none.
  const far = parseLrc("[00:01.00] どこにだって\n[00:04.00] どこにだって\n[00:07.00] どこにだって\n[00:10.00] 僕の空\n[00:12.00] 青い空");
  const farNotes = (at: number, a: [string, number, number][]) => { let t = at; return ([["do", 0.2, 60], ["ko", 0.2, 62], ["ni", 0.2, 60], ["da", 0.2, 62], ...a, ["te", 0.4, 65]] as [string, number, number][]).map(([l, n, pitch]): Note => [t, (t += n), l, pitch]); };
  const going = [...farNotes(11, [["a", 0.2, 64]]), ...farNotes(14, [["-", 0.05, 64]]), ...farNotes(17, [["a", 0.2, 62]]), ...sungFrom(20, [["bo", 0.2], ["ku", 0.2], ["no", 0.2], ["so", 0.2], ["ra", 1.2]]), ...sungFrom(22, [["a", 0.2], ["o", 0.2], ["i", 0.2], ["so", 0.2], ["ra", 0.2]]).map(([a, b, l]): Note => [a, b, l, 64])];
  assert.deepEqual(applyTiming(far, await readLines(far, {}, [going])).lines.map(hangulOf), ["도코니다앗테", "도코니닷테", "도코니닷테", "보쿠노 소라", "아오이 소라"]);
  }, async () => {
  // Endings and particles in katakana are read as the hiragana they stand for; a loanword beside kanji stays one.
  const old = ["歌モ聞コエナイヨ", "東京シンデレラ"];
  assert.deepEqual(applyTiming(old.map((t) => parseLrc(`[00:01.00] ${t}`)[0]!), { lines: await readOf(old) }).lines.map(hangulOf), ["우타모 키코에나이요", "토우쿄우 신데레라"]);
  }, async () => {
  // A word cut short on one note stays there: its long mark does not take a note seconds later. Latin words go on the notes that spell them.
  const roll = parseLrc("[00:01.00] 僕の空\n[00:03.00] ロックンロール\n[00:04.00] かき鳴らす\n[00:06.00] don't stop, don't stop!\n[00:08.00] 夜の雨");
  const one = (notes: [string, number][]) => notes.map(([l, at], i): Note => [at, Math.min(at + 0.3, notes[i + 1]?.[1] ?? 99), l, 60]);
  const first = one([["bo", 11], ["ku", 11.2], ["no", 11.5], ["so", 12], ["ra", 12.3], ["ro", 13], ["ku", 13.2], ["n", 13.3], ["ro", 13.4], ["do", 16.3], ["n", 16.5], ["su", 16.6], ["ta", 16.7], ["pu", 16.9], ["do", 17.3], ["n", 17.5], ["su", 17.6], ["ta", 17.7], ["pu", 17.9], ["yo", 18], ["ru", 18.3], ["no", 18.6], ["a", 19], ["me", 19.3]]);
  const second = one([["ka", 13.7], ["ki", 13.9], ["na", 14.1], ["ra", 14.3], ["su", 14.5]]);
  // Regression caught: the ああ at a line's end, held on one note, took the two notes of a humming 18s later, and the chorus could not hold its last line.
  const sigh = parseLrc("[00:01.00] 僕の空\n[00:04.00] 君の声\n[00:07.00] 止められない 嗚呼\n[00:30.00] 夜の雨");
  const sighed = one([["bo", 11], ["ku", 11.2], ["no", 11.5], ["so", 12], ["ra", 12.3], ["ki", 14], ["mi", 14.2], ["no", 14.4], ["ko", 14.6], ["e", 14.8], ["to", 17], ["me", 17.3], ["ra", 17.6], ["re", 17.9], ["na", 18.2], ["i", 18.5], ["a", 18.8], ["a", 34], ["a", 34.3], ["yo", 40], ["ru", 40.3], ["no", 40.6], ["a", 41], ["me", 41.3]]);
  const [{ lines: rolled }, unsure, sighs] = await Promise.all([readLines(roll, {}, [first, second]), readLines(roll, {}, [first, [...first, ...second]]), readLines(sigh, {}, [sighed])]);
  assert.ok(rolled[1]!.times!.slice(-3).every((t) => t !== null && t[1] < 4), `the roll ends at ${JSON.stringify(rolled[1]!.times)}`);
  assert.equal(Math.round(sighs.lines[2]!.times!.at(-1)![0] * 10) / 10, 8.8);
  // Whose voice sings a line, and none in particular where both do.
  assert.deepEqual([rolled[0]!.voices, rolled[2]!.voices], [[0, 0, 0], [1, 1, 1, 1, 1]]);
  assert.deepEqual(unsure.lines[0]!.voices, [null, null, null]);
  assert.deepEqual(rolled[3]!.times!.map((t) => t && Math.round(t[0] * 10) / 10), [6.3, 6.6, 7.3, 7.6]);
  }, async () => {
  // ん and ー are written as they are sung: a syllable of their own on a full note, else closing the one before, also when the tuner cut a note in two for them.
  const pace = parseLrc("[00:01.00] 残酷な天使のテーゼ\n[00:04.00] 残酷な天使のテーゼ\n[00:07.00] 残酷な天使のテーゼ\n[00:10.00] 少年よ神話になれ");
  const run = (at: number, notes: [string, number][]) => { let t = at; return notes.map(([l, n]): Note => [t, (t += n), l, 60]); };
  const full = (n: number): [string, number][] => ["ざ", "ん", "こ", "く", "な", "て", "ん", "し", "の", "て", "-", "ぜ"].map((l) => [l, l === "ん" || l === "-" ? n : 0.2]);
  const chorus = [
    ...run(11, full(0.2)), ...run(14, full(0.08)), ...run(17, [["ざん", 0.4], ["こ", 0.2], ["く", 0.2], ["な", 0.2], ["てん", 0.4], ["し", 0.2], ["の", 0.2], ["て", 0.4], ["ぜ", 0.2]]),
    ...run(20, [["しょ", 0.2], ["う", 0.2], ["ね", 0.2], ["ん", 0.2], ["よ", 0.2], ["し", 0.1], ["ん", 0.1], ["わ", 0.2], ["に", 0.2], ["な", 0.2], ["れ", 0.2]]),
  ];
  assert.deepEqual(applyTiming(pace, await readLines(pace, {}, [chorus])).lines.map(hangulOf), ["자은코쿠나 테은시노 테에제", "잔코쿠나 텐시노 테-제", "잔코쿠나 텐시노 테-제", "쇼우네응요 싱와니 나레"]);
  });

  passed = true;
} finally {
  await finish(passed);
}
