/**
 * Random-chorus karaoke videos from a memory note, without a model: the note's songs of one concept are shuffled, each chorus is cut out of
 * its published off-vocal track, lyrics come from lrclib and their times from the singing itself (karaoke-timing.ts), and one clip per song
 * (karaoke-film.ts) is joined into a video with a description for YouTube. Lyrics are fetched for each run; they stay only in the finished picture.
 * The screen is laid out as Korean karaoke machines (TJ) show Japanese songs: two large rows, each with its reading in Hangul under it, and the
 * melody of the tuning file is played faintly under the backing (karaoke-guide.ts).
 *
 * A note line: `- 58-85 [title](https://youtu.be/<id>) artist | 한글 <Korean title> | 반주 <url>#<part of the file name> | 조교 <url>#<part of the file name> <another url> | 밀기 0.3 |
 * 읽기 煩い=うるさい, 本気=まじ | 파트 <name>#<rrggbb> <name>#<rrggbb> | 표기 <credit>`. 파트, for a song of several singers, names who sings each voice
 * of the tuning files, in their order, and the colour of what they sing alone. Seconds are of the linked video. 밀기 is how much later the backing runs than the lyrics'
 * times; when the singing was heard it is found by itself. 조교 names tuning files (karaoke-score.ts; #목소리4-1.69초 takes one voice, 1.69s earlier than written), whose notes then time the lyrics and say how their kanji are read. 읽기 mends readings the dictionary gets wrong where no tuning file sings them. A song without 반주 is used only when a
 * file named after its video id or title lies in the backing folder.
 * 시각 <word>=<from>-<to>, ... says when a word is sung that neither the tuning file nor the voice times, in seconds of the backing. 보류 <why> leaves a song out.
 * 보컬 <url> <url> names the singing alone as its author published it (all voices of it), as long as the backing: the lines are then timed by it, not by the short preview.
 * 작곡 <name> is the artist as Koreans write the name; the screen and the description show it, the searches go on by the artist's own.
 * The linked video runs dark and soft behind the words (karaoke-picture.ts), laid on the backing by its sound; where that says nothing sure, 화면 <seconds> is how
 * much later the backing runs than the video, and 화면 없음 leaves a plain ground.
 * 가사 <number> takes one entry of lrclib instead of what a search for the title and the artist finds.
 *
 * Judgement goes into the note; from there on nothing is guessed. The same note, concept, count and seed give the same video, and whatever the note
 * leaves open (a word without a time, a tuning file that cannot be placed) is an error that names it, never a video with a guess in it.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { defaultPaths } from "../config/paths.ts";
import { readZip } from "../mcp/drive-unzip.ts";
import { followPublic } from "../web/public-url.ts";
import { durationOf } from "./frames.ts";
import { FPS, HEIGHT, openStudio, WIDTH, type Behind, type Sheet, type Show, type Sweep } from "./karaoke-film.ts";
import { guideLine, guideWav, smoothed, type GuideNote } from "./karaoke-guide.ts";
import { backdropOf, barsOff, type Backdrop } from "./karaoke-picture.ts";
import { readScore, type Note } from "./karaoke-score.ts";
import { applyTiming, bareTitle, ffmpeg, gapsOf, giveTimes, inputOf, keptAnswer, later, looseOf, made, strayOf, timeLines, type Given, type Glyph, type Line, type Phrase, type Timing } from "./karaoke-timing.ts";
import { formatOf } from "./measure.ts";

/** A singer of a song with several, and the colour of what they sing alone. */
export type Part = { name: string; color: string };
export type Song = { parts?: Part[]; id: string; title: string; korean?: string; artist: string; maker?: string; from: number; to: number; backing?: string; scores?: string[]; vocals?: string[]; lyrics?: number; picture?: number | "none"; shift?: number; readings?: Record<string, string>; given?: Given[]; held?: string; credit?: string };
export type Concept = { name: string; songs: Song[] };
type LyricsItem = { trackName?: string; duration?: number; hasWordSync?: boolean; syncedLyrics?: string | null; lyricsfile?: string | null };

/** Seconds of backing heard before the first word: the one before fading into it, the title card, then the first rows with a count of four. */
const LEAD = 6.4;
const CARD = 3.8;
/** Seconds of backing after the last word, the last FADE of them dying away while the next song comes up: a chorus that stops with its last word sounds cut off. */
const [TAIL, FADE] = [2.8, 2.2];
/** The pictures change over in the middle of that, faster: two screens of text over each other cannot be read. */
const DISSOLVE = 1;
const MAX_BACKING_BYTES = 1_000_000_000;

export function parseSongs(note: string): Concept[] {
  const concepts: Concept[] = [];
  for (const line of note.split("\n")) {
    const head = /^## (.+)$/.exec(line);
    if (head) concepts.push({ name: head[1]!.trim(), songs: [] });
    const m = /^- ([\d.]+)-([\d.]+) \[(.+)\]\(https:\/\/youtu\.be\/([\w-]{11})\) (.+)$/.exec(line);
    if (!m || concepts.length === 0) continue;
    const [artist, ...rest] = m[5]!.split(" | ").map((s) => s.trim());
    const field = (name: string) => rest.find((r) => r.startsWith(`${name} `))?.slice(name.length + 1).trim();
    const [backing, credit, held, moved] = [field("반주"), field("표기"), field("보류"), field("밀기")];
    const shift = moved === undefined ? undefined : Number(moved);
    if (shift !== undefined && !Number.isFinite(shift)) throw new Error(`${m[3]}: 밀기 must be seconds`);
    const given = field("시각")?.split(",").map((p): Given => {
      const [, word, from, to] = /^\s*(.+?)\s*=\s*([\d.]+)-([\d.]+)\s*$/.exec(p) ?? [];
      if (word === undefined || !(Number(from) < Number(to))) throw new Error(`${m[3]}: 시각 must be like Oh my God=48.3-49.1, 消える=70-71.2`);
      return [word, Number(from), Number(to)];
    });
    const [korean, maker, read, scores, vocals] = [field("한글"), field("작곡"), field("읽기"), field("조교")?.split(/\s+/), field("보컬")?.split(/\s+/)];
    const pairs = read?.split(",").map((p) => p.split("=").map((s) => s.trim()));
    if (pairs?.some((p) => p.length !== 2 || !/^[ぁ-ゖァ-ヶー]+$/.test(p[1]!))) throw new Error(`${m[3]}: 읽기 must be like 本気=まじ, 煩い=うるさい`);
    const readings = pairs && (Object.fromEntries(pairs) as Record<string, string>);
    const lyrics = field("가사");
    if (lyrics !== undefined && !/^\d+$/.test(lyrics)) throw new Error(`${m[3]}: 가사 must be the number of an lrclib entry`);
    const shown = field("화면");
    const picture = shown === undefined ? undefined : shown === "없음" ? "none" : Number(shown);
    if (Number.isNaN(picture)) throw new Error(`${m[3]}: 화면 must be seconds or 없음`);
    const parts = field("파트")?.split(/\s+/).map((p): Part => {
      const [, name, color] = /^(.+)(#[0-9a-f]{6})$/i.exec(p) ?? [];
      if (name === undefined) throw new Error(`${m[3]}: 파트 must be like 린#FFD24A みきとP#6CC4FF`);
      return { name, color: color! };
    });
    concepts.at(-1)!.songs.push({ ...(parts ? { parts } : {}), id: m[4]!, title: m[3]!, artist: artist!, from: Number(m[1]), to: Number(m[2]), ...(shift === undefined ? {} : { shift }), ...(picture === undefined ? {} : { picture }), ...(given ? { given } : {}), ...(held ? { held } : {}), ...(korean ? { korean } : {}), ...(maker ? { maker } : {}), ...(backing ? { backing } : {}), ...(scores ? { scores } : {}), ...(vocals ? { vocals } : {}), ...(lyrics ? { lyrics: Number(lyrics) } : {}), ...(readings ? { readings } : {}), ...(credit ? { credit } : {}) });
  }
  return concepts.filter((c) => c.songs.length > 0);
}

/** How long a character is sung beside a kana; 0 for what is not sung. */
const weight = (ch: string): number =>
  /[ゃゅょぁぃぅぇぉャュョァィゥェォ]/.test(ch) || !/[\p{L}\p{N}ー]/u.test(ch) ? 0 : /\p{Script=Han}/u.test(ch) ? 1.8 : /\p{Script=Latin}/u.test(ch) ? 0.45 : 1;
const weigh = (text: string) => [...text].reduce((n, ch) => n + weight(ch), 0);

/** Spreads a stretch of text over start..end by the weight of its characters. */
function spread(text: string, start: number, end: number): Glyph[] {
  const total = weigh(text);
  let at = start;
  return [...text].map((ch) => {
    const from = at;
    at += total === 0 ? 0 : ((end - start) * weight(ch)) / total;
    return { ch, start: from, end: at };
  });
}

/** Lines of [text, start, latest end] parts. A part is not stretched over the rest that follows it: singing stays under half a second a kana. */
function lineOf(parts: { text: string; start: number }[], end: number): Line {
  const glyphs = parts.flatMap((p, i) => {
    const until = Math.max(p.start, Math.min(parts[i + 1]?.start ?? end, p.start + 0.4 + weigh(p.text) * 0.45));
    return spread(p.text, p.start, until);
  });
  return { start: parts[0]!.start, end: glyphs.at(-1)?.end ?? end, glyphs };
}

/** A reading some write in brackets behind its kanji, 永遠（トワ）, is not sung a second time; a chorus there, 空（ラララ）, is. */
const unread = (s: string): string => s.replace(/(\p{Script=Han})[（(]([ぁ-ゖァ-ヶー]+)[）)]/gu, (all, kanji: string, kana: string) => (/(.)\1/u.test(kana) ? all : kanji));

/** A line that only names a part of the song, [Chorus] or [Verse 1: Miku], is not sung. */
const isHeading = (s: string): boolean => /^\s*\[[^\]]*\]\s*$/.test(s);

/** lrclib's line times ([mm:ss.xx] text); an empty line or a heading ends the one before it. Brackets and commas, which each writer sets otherwise, only take a row's room: a space stands for them. */
export function parseLrc(lrc: string): Line[] {
  const rows = lrc.split("\n").flatMap((l) => {
    const m = /^\[(\d+):(\d+(?:\.\d+)?)\]\s*(.*?)\s*$/.exec(l);
    return m ? [{ start: Number(m[1]) * 60 + Number(m[2]), text: isHeading(m[3]!) ? "" : unread(m[3]!).replace(/[\s\u3000]*[（）()「」『』、。，,"“”][\s\u3000（）()「」『』、。，,"“”]*/g, " ").trim() }] : [];
  });
  return rows.flatMap((r, i) => (r.text === "" ? [] : [lineOf([r], rows[i + 1]?.start ?? r.start + 8)]));
}

const unquote = (s: string): string => {
  if (s.startsWith("'") && s.endsWith("'") && s.length > 1) return s.slice(1, -1).replaceAll("''", "'");
  if (!s.startsWith('"')) return s;
  try {
    return String(JSON.parse(s));
  } catch {
    return s.slice(1, -1);
  }
};

/** lrclib's word times: the `lines:` part of its lyricsfile, in the fixed YAML shape it is written in. */
export function parseLyricsfile(yaml: string): Line[] {
  type Raw = { start: number; end: number; words: { text: string; start: number }[] };
  const raws: Raw[] = [];
  let inside = false;
  for (const l of yaml.split("\n")) {
    if (/^\S/.test(l) && !l.startsWith("- ")) inside = l.startsWith("lines:");
    if (!inside) continue;
    const raw = raws.at(-1);
    let m: RegExpExecArray | null;
    if (/^- /.test(l)) raws.push({ start: NaN, end: NaN, words: [] });
    else if (raw && (m = /^  (start|end)_ms: (\d+)/.exec(l))) raw[m[1] as "start" | "end"] = Number(m[2]) / 1000;
    else if (raw && (m = /^  - text: (.*)$/.exec(l))) raw.words.push({ text: unquote(m[1]!), start: NaN });
    else if (raw && (m = /^    start_ms: (\d+)/.exec(l)) && raw.words.length > 0) raw.words.at(-1)!.start = Number(m[1]) / 1000;
  }
  return raws.filter((r) => r.words.length > 0 && !isHeading(r.words.map((w) => w.text).join("")) && r.words.every((w) => Number.isFinite(w.start))).map((r) => lineOf(r.words, Number.isFinite(r.end) ? r.end : r.words.at(-1)!.start + 2));
}

/** The lyrics that fit a track of this length: the song by its own name before what may be a remix with other words, word times before line times, then the closest length. */
export function pickLyrics(items: LyricsItem[], seconds: number, title?: string, noted = false): { lines: Line[]; words: boolean; seconds: number } | undefined {
  const off = (i: LyricsItem) => Math.abs((i.duration ?? 0) - seconds);
  const named = (i: LyricsItem) => Number(title !== undefined && i.trackName !== undefined && bareTitle(i.trackName) === bareTitle(title));
  const japanese = (i: LyricsItem) => Number(/[ぁ-ゖァ-ヶ]/.test(i.syncedLyrics ?? i.lyricsfile ?? ""));
  // A backing may have a longer lead or tail than the song: under its own name a few more seconds pass, and the singing tells the shift.
  const close = (i: LyricsItem) => Number(off(i) <= 3);
  const near = items.filter((i) => off(i) <= (named(i) ? 10 : 3)).sort((a, b) => japanese(b) - japanese(a) || named(b) - named(a) || close(b) - close(a) || Number(b.hasWordSync ?? false) - Number(a.hasWordSync ?? false) || off(a) - off(b));
  const text = (l: Line) => l.glyphs.map((g) => g.ch).join("").replace(/[^\p{L}\p{N}ー]/gu, "");
  const all = (lines: Line[]) => lines.map(text).join("");
  for (const i of near) {
    const written = parseLrc(i.syncedLyrics ?? "");
    const words = i.hasWordSync && i.lyricsfile ? parseLyricsfile(i.lyricsfile) : [];
    // An entry's word times may be of another version than its lines: then the lines are the song. A remix with other words still shares most of them.
    const said = all(words);
    const byWord = written.filter((l) => said.includes(text(l))).length >= 0.95 * written.length ? words : [];
    const lines = byWord.length > 0 ? byWord : written;
    if (lines.length === 0) continue;
    // Many write a word that is sung three times once: of the same lyrics the fullest are taken. Word times are worth more than that, unless notes will time the lines.
    const same = (o: Line[]) => all(o).length <= 1.3 * all(lines).length && lines.filter((l) => all(o).includes(text(l))).length >= 0.8 * lines.length;
    const fuller = byWord.length > 0 && !noted ? [] : near.filter((o) => named(o) === named(i) && close(o) === close(i)).map((o) => ({ seconds: o.duration!, lines: parseLrc(o.syncedLyrics ?? "") })).filter((o) => all(o.lines).length > all(lines).length && same(o.lines));
    const fullest = fuller.sort((a, b) => all(b.lines).length - all(a.lines).length)[0];
    return fullest ? { ...fullest, words: false } : { lines, words: byWord.length > 0, seconds: i.duration! };
  }
  return undefined;
}

/** Lyrics written for the linked video, in a backing's time. */
const shifted = (lyrics: Line[], by: number): Line[] => lyrics.map((l) => ({ start: l.start + by, end: l.end + by, glyphs: l.glyphs.map((g) => later(g, by)), ...(l.phrases ? { phrases: l.phrases.map(([from, said]): Phrase => [from, said.map((g) => later(g, by))]) } : {}) }));

/** The part of the lyrics (in the backing's time) a chorus covers, and the stretch of backing to cut for it. by: how much later the backing runs than the note's seconds. */
export function chorusOf(song: Pick<Song, "from" | "to">, moved: Line[], by: number): { start: number; seconds: number; lines: Line[]; beside: string[] } | undefined {
  const [from, to] = [song.from + by, song.to + by];
  const first = moved.filter((l) => Math.abs(l.start - from) <= 2.5).sort((a, b) => Math.abs(a.start - from) - Math.abs(b.start - from))[0] ?? moved.find((l) => l.start >= from);
  if (first === undefined) return undefined;
  const lines = moved.filter((l) => l.start >= first.start && l.start < to - 0.5);
  if (lines.length === 0) return undefined;
  const last = Math.max(...lines.map((l) => l.end));
  const start = Math.max(0, first.start - LEAD);
  // Whole tenths are whole frames at 30 fps, so picture and sound of the joined clips cannot drift apart.
  const seconds = Math.ceil((last + TAIL - start) * 10) / 10;
  // What is sung right before and after shows whoever set the seconds when a chorus was begun at its second line or left before its last.
  const said = (l: Line) => l.glyphs.map((g) => g.ch).join("");
  const [before, after] = [moved.findLast((l) => l.start < first.start), moved.find((l) => l.start > lines.at(-1)!.start)];
  const beside = [...(before && first.start - before.end < 3 ? [`before: ${said(before)} (${Math.max(0, first.start - before.end).toFixed(1)}s)`] : []), ...(after && after.start - last < 3 ? [`after: ${said(after)} (${Math.max(0, after.start - last).toFixed(1)}s)`] : [])];
  return { start, seconds, lines, beside };
}

const em = (ch: string) => (/[\s\u3000]/.test(ch) ? 0.35 : /[A-Z@&%]/.test(ch) ? 0.75 : /[\u0020-\u007e]/.test(ch) ? 0.55 : 1);
const widthOf = (glyphs: Glyph[]) => glyphs.reduce((n, g) => n + em(g.ch), 0);
/** The rows' font size and what of the 1470 px between the margins one holds before it is cut. */
const [ROW_PX, ROW_WIDTH] = [126, 1470];
const ROW_EM = 13;
/** A phrase as it is sung and as it is read in Hangul. */
export type Word = { glyphs: Glyph[]; hangul: Glyph[] };
export type Row = Word[];

const blank = (g: Glyph | undefined) => g !== undefined && /[\s\u3000]/.test(g.ch);
const gap = (at: number): Glyph => ({ ch: " ", start: at, end: at });

/**
 * Cuts the chorus into rows where the singing rests, whatever lines the lyrics are written in (次期 / には / 嘘に). Only what is sung on without a rest
 * for longer than a row is cut elsewhere: at the longest breath that leaves rows of a fair length, rather at a written space or line than inside a word.
 */
export function rowsOf(lines: readonly Line[]): Row[] {
  /** rest: seconds unsung before it. seam: how bad a cut there is when it is sung on without a rest. clings: it is read as one word with the phrase before it. */
  type Chunk = Word & { rest: number; seam: number; clings: boolean };
  const chunks: Chunk[] = [];
  for (const [n, line] of lines.entries()) {
    const phrases: Phrase[] = line.phrases?.length ? line.phrases : [[0, []]];
    for (const [i, [from, hangul]] of phrases.entries()) {
      const [before, glyphs] = [chunks.at(-1), line.glyphs.slice(i === 0 ? 0 : from, phrases[i + 1]?.[0])];
      if (glyphs.every(blank)) continue;
      const rest = before ? glyphs.find((g) => !blank(g))!.start - before.glyphs.filter((g) => !blank(g)).at(-1)!.end : 0;
      // A line that begins with a particle or a verb's ending after a line of a word or two goes on with that word.
      const clings = i === 0 && n > 0 && widthOf(lines[n - 1]!.glyphs) < 3.5 && rest < 1 && /[てでにはをがの]/.test(glyphs[0]!.ch);
      if (before && i === 0 && !clings) before.glyphs.push(gap(before.glyphs.at(-1)!.end));
      chunks.push({ glyphs, hangul, clings, rest, seam: clings ? 2.4 : i === 0 ? 0.15 : /[\s\u3000？！?!、。]/.test(before?.glyphs.at(-1)?.ch ?? "") ? 0.8 : 2 });
    }
  }
  // best[i]: the cheapest way to set the first i phrases, and where its last row begins.
  const best: { cost: number; from: number }[] = [{ cost: 0, from: 0 }];
  for (let to = 1; to <= chunks.length; to++) {
    best[to] = { cost: Infinity, from: to - 1 };
    for (let from = to - 1; from >= 0; from--) {
      const own = chunks.slice(from, to);
      const wide = widthOf(own.flatMap((c) => c.glyphs)) - (blank(own.at(-1)!.glyphs.at(-1)) ? 0.35 : 0);
      if (wide > ROW_EM + 1.4 && own.length > 1) break;
      const { rest, seam } = chunks[from]!;
      const cut = from === 0 ? 0 : seam * (1 - Math.min(1, Math.max(0, rest) / 0.35));
      // A rest inside a row; a second voice that sets in before the first has ended has its own row.
      const inside = own.slice(1).reduce((sum, c) => sum + (c.rest < -0.1 ? 10 : Math.min(10, (Math.max(0, c.rest) / 0.35) ** 2)), 0);
      const cost = best[from]!.cost + 0.4 + cut + inside + 1.5 * Math.max(0, 1 - wide / 5) ** 2 + (wide > ROW_EM ? 0.15 : 0);
      if (cost < best[to]!.cost) best[to] = { cost, from };
    }
  }
  const rows: Row[] = [];
  for (let to = chunks.length; to > 0; to = best[to]!.from) {
    const own = chunks.slice(best[to]!.from, to);
    const row: Row = [];
    for (const { glyphs, hangul, clings } of own) {
      const last = row.at(-1);
      if (clings && last) row[row.length - 1] = { glyphs: [...last.glyphs, ...glyphs], hangul: [...last.hangul, ...hangul] };
      else row.push({ glyphs: [...glyphs], hangul });
    }
    while (blank(row[0]!.glyphs[0])) row[0]!.glyphs.shift();
    while (blank(row.at(-1)!.glyphs.at(-1))) row.at(-1)!.glyphs.pop();
    rows.unshift(row);
  }
  return rows;
}

const readWidth = (hangul: Glyph[]) => hangul.reduce((n, g) => n + (/[가-힣]/.test(g.ch) ? 0.92 : 0.55), 0);
/** Between two words that are written together the row is opened by this much of a character, so that the words can be told apart in the Hangul too. */
const WORD_GAP = 0.25;
const opens = (row: Row, k: number) => k < row.length - 1 && !blank(row[k]!.glyphs.at(-1));
const rowWidth = (row: Row) => row.reduce((n, w, k) => n + widthOf(w.glyphs) + (opens(row, k) ? WORD_GAP : 0), 0);

/** Where a word's characters end, before the space after it. */
const endOf = (word: Word) => word.glyphs.findLastIndex((g) => !blank(g)) + 1;

/** How the Hangul of a row lies under it, each word's in one piece so that it can be read at a glance: its font size, and how far each word's stands off the middle of its own Japanese where neighbours need the room. */
export function readingOf(row: Row, size: number): { px: number; off: number[] } {
  /** room: what it keeps from the word before it, in Hangul letters. */
  const reads: { middle: number; width: number; room: number }[] = [];
  let x = 0;
  for (const [k, w] of row.entries()) {
    reads.push({ middle: x + (widthOf(w.glyphs.slice(0, endOf(w))) * size) / 2, width: readWidth(w.hangul), room: k === 0 ? 0 : 0.35 });
    x += (widthOf(w.glyphs) + (opens(row, k) ? WORD_GAP : 0)) * size;
  }
  const px = Math.min(60, Math.floor((x + 100) / (reads.reduce((n, r) => n + r.width + r.room, 0) || 1)));
  const at = reads.map((r) => r.middle);
  for (let round = 0; round < 200; round++) {
    for (let k = 1; k < at.length; k++) {
      const over = at[k - 1]! + ((reads[k - 1]!.width + reads[k]!.width) / 2 + reads[k]!.room) * px - at[k]!;
      if (over > 0) [at[k - 1], at[k]] = [at[k - 1]! - over / 2, at[k]! + over / 2];
    }
  }
  // To the left of the row is the count.
  for (const [k, { width, room }] of reads.entries()) at[k] = Math.max(at[k]!, (k === 0 ? -10 : at[k - 1]! + (reads[k - 1]!.width / 2 + room) * px) + (width / 2) * px);
  return { px, off: at.map((v, k) => Math.round(v - reads[k]!.middle)) };
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
/** Sung characters, on every ground. */
const SUNG = "#FFA8FF";
/** Dark ground, two lights on it, and the title card's two ends. */
const LOOKS = [["#0B1730", "#2E6FA8", "#7A4FC0", "#1F6FA8", "#7A4FC0"], ["#22101E", "#B0486E", "#5B3FA0", "#B25A10", "#B0404A"], ["#0A201C", "#2C8C74", "#2F5FA0", "#1E7A62", "#2F6FA8"], ["#170F2C", "#6A48C8", "#B0487A", "#5A3FB0", "#B0487A"], ["#24140A", "#B8692A", "#8A2F4A", "#A8561A", "#A03A50"]] as const;
const n2 = (n: number) => Number(n.toFixed(3));

/** Where the two rows stand on the screen: the room of one with its ruby and Hangul, beside the count. In it, from its top, what of a letter's kind is filled. All in eights (copy in karaoke-film.ts). */
const [SLOT_X, SLOT_H, SLOT_TOPS] = [240, 296, [232, 584]] as const;
const BANDS = { ruby: [0, 64], sung: [64, 200], read: [200, SLOT_H] } as const;

/** One song's clip, to be filmed (karaoke-film.ts): a title card, a count of four, then two rows at a time, each character filled while it is sung. */
export function clipSheet(a: { concept: string; song: Pick<Song, "title" | "artist" | "korean" | "maker" | "parts">; index: number; total: number; start: number; seconds: number; lines: Line[]; video?: boolean }): Sheet {
  const [ground, light, light2, left, right] = LOOKS[a.index % LOOKS.length]!;
  const rows = rowsOf(a.lines).map((r) => r.map((w): Word => ({ hangul: w.hangul.map((g) => later(g, -a.start)), glyphs: w.glyphs.map((g) => later(g, -a.start)) })));
  const starts = rows.map((r) => r[0]!.glyphs[0]!.start);
  const ends = rows.map((r) => r.at(-1)!.glyphs.at(-1)!.end);
  const first = starts[0] ?? 0;
  const cardEnd = Math.max(0.5, Math.min(CARD, first - 2.2));
  const counts = first - 2 > cardEnd;
  const shows: Show[] = [];
  const sweeps: Sweep[] = [];
  // The sheet: pieces of the screen on their ground, one under the other.
  const panels: string[] = [];
  let height = 0;
  const piece = (inner: string, y: number, h: number): number => {
    panels.push(`<div class="panel" style="height:${h}px"><div class="screen" style="top:${-y}px">${a.video ? "" : `<div class="light" id="l1"></div><div class="light" id="l2"></div>`}${inner}</div></div>`);
    height += h;
    return height - h;
  };
  const [name, maker] = [a.song.korean ?? a.song.title, a.song.maker ?? a.song.artist];
  const titleSize = Math.min(120, Math.floor(1400 / widthOf([...a.song.title].map((ch) => ({ ch, start: 0, end: 0 })))));
  const card = `<div id="box"><div id="title" style="font-size:${titleSize}px">${esc(a.song.title)}</div>${a.song.korean ? `<div id="korean">${esc(a.song.korean)}</div>` : ""}<div id="artist">${esc(maker)}</div></div><div class="info" style="left:180px;width:1050px"><em>랜덤사비</em>${esc(a.concept)}</div><div class="info" style="left:1290px;width:450px"><em>곡</em>${a.index + 1} / ${a.total}</div>`;
  const now = `<div id="now">${esc(name)} · ${esc(maker)}${a.song.parts ? [...a.song.parts, { name: "같이", color: SUNG }].map((p) => `<span style="color:${p.color}">${esc(p.name)}</span>`).join("") : ""}</div>`;
  shows.push({ at: 0, x: 0, y: 0, w: WIDTH, h: HEIGHT, sheetY: piece(card, 0, HEIGHT) });
  const bare = piece(now, 0, HEIGHT);
  shows.push({ at: cardEnd, x: 0, y: 0, w: WIDTH, h: HEIGHT, sheetY: bare });
  if (counts) {
    const strips = piece(["", "on", "past"].map((state, s) => `<div class="count ${state}" style="left:${s * SLOT_X}px">${[4, 3, 2, 1].map((n) => `<b>${n}</b>`).join("")}</div>`).join(""), 0, HEIGHT);
    shows.push({ at: first - 2, x: 0, y: 0, w: SLOT_X, h: HEIGHT, sheetY: strips });
    for (let k = 0; k < 4; k++) for (const s of [1, 2]) shows.push({ at: first - 2.5 + (k + s) * 0.5, x: k * 60, y: 0, w: 60, h: HEIGHT, sheetX: s * SLOT_X + k * 60, sheetY: strips });
    shows.push({ at: first, x: 0, y: 0, w: SLOT_X, h: HEIGHT, sheetY: bare });
  }
  for (const [i, r] of rows.entries()) {
    const show = i < 2 ? cardEnd : Math.min(ends[i - 2]! + 0.15, starts[i]! - 0.1);
    const hide = rows[i + 2] === undefined ? a.seconds : Math.min(ends[i]! + 0.15, starts[i + 2]! - 0.1);
    const size = Math.min(ROW_PX, Math.floor(ROW_WIDTH / rowWidth(r)));
    const { px, off } = readingOf(r, size);
    const top = SLOT_TOPS[i % 2]!;
    const filledAt = height + SLOT_H;
    const letter = (g: Glyph, kind: keyof typeof BANDS, over = ""): string => {
      if (blank(g)) return `<b class="gap"></b>`;
      // Two voices at once may need the row's place before it is sung out: it still leaves the screen filled.
      const [from, to] = [Math.min(g.start, hide - 0.15), Math.min(g.end, hide - 0.1)];
      const points = [[from, 0], ...(g.via ?? []).filter(([t]) => t > from + 0.01 && t < to - 0.01), [Math.max(from + 0.04, to), 1]] as [number, number][];
      const [from_, to_] = BANDS[kind];
      const n = sweeps.push({ points, after: show, y: top + from_, h: to_ - from_, sheetY: filledAt + from_, plainY: filledAt - SLOT_H + from_ }) - 1;
      const part = g.voice === undefined ? undefined : a.song.parts?.[g.voice];
      return `<b${part ? ` style="--part:${part.color}"` : ""} data-sweep="${n}" data-ch="${esc(g.ch)}">${over}${esc(g.ch)}</b>`;
    };
    const sung = (g: Glyph) => {
      if (!g.ruby) return letter(g, "sung");
      // A reading wider than its kanji may lean a little over the neighbours; a longer one is drawn smaller.
      const { kana, over } = g.ruby;
      const small = Math.min(0.36, (over + 0.4) / kana.reduce((n, k) => n + k.ch.length, 0));
      return letter(g, "sung", `<em style="font-size:${n2(small)}em;width:${n2((over + 1) / small)}em;left:${n2(-0.5 / small)}em">${kana.map((k) => letter(k, "ruby")).join("")}</em>`);
    };
    let html = "";
    for (const [k, w] of r.entries()) {
      const end = endOf(w);
      html += `<span class="word">${w.glyphs.slice(0, end).map(sung).join("")}<span class="read" style="font-size:${px}px;margin-left:${off[k]}px">${w.hangul.map((g) => letter(g, "read")).join("")}</span></span>`;
      html += w.glyphs.slice(end).map(sung).join("") + (opens(r, k) ? `<b class="open"></b>` : "");
    }
    const row = (state: string) => piece(`<div class="row ${i % 2 === 0 ? "up" : "down"} ${state}" style="font-size:${size}px">${html}</div>`, top, SLOT_H);
    // It stays until the next row of its place covers it.
    shows.push({ at: show, x: SLOT_X, y: top, w: WIDTH - SLOT_X, h: SLOT_H, sheetY: row("") });
    row("done");
  }
  const html = `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><style>
@font-face { font-family: JP; src: local('Hiragino Sans W7'), local('HiraginoSans-W7'); }
@font-face { font-family: KR; src: local('Apple SD Gothic Neo Bold'), local('AppleSDGothicNeo-Bold'); }
body { margin: 0; }
::-webkit-scrollbar { display: none; }
.panel { position: relative; width: ${WIDTH}px; overflow: hidden; }
.screen { position: absolute; left: 0; width: ${WIDTH}px; height: ${HEIGHT}px; overflow: hidden; ${a.video ? "" : `background: ${ground}; `}color: #fff; font-family: JP, KR, sans-serif; font-weight: 700; }
.light { position: absolute; width: 1500px; height: 1500px; border-radius: 50%; opacity: 0.55; }
#l1 { left: -150px; top: -570px; background: radial-gradient(circle, ${light} 0%, transparent 68%); }
#l2 { left: 520px; top: 80px; background: radial-gradient(circle, ${light2} 0%, transparent 68%); }
#box { position: absolute; left: 180px; top: 270px; width: 1560px; height: 380px; background: linear-gradient(90deg, ${left}, ${right}); display: flex; flex-direction: column; align-items: center; justify-content: center; }
#title { line-height: 1.3; white-space: nowrap; }
#korean { font-family: KR; font-size: 52px; line-height: 1.4; }
#artist { font-family: KR, JP; font-size: 44px; line-height: 1.4; margin-top: 10px; }
.info { position: absolute; top: 676px; height: 62px; border-bottom: 2px solid #ffffff99; font-family: KR; font-size: 38px; line-height: 1.4; white-space: nowrap; }
.info em { font-style: normal; color: #FFE680; margin-right: 18px; }
#now { position: absolute; left: 255px; top: 72px; width: 1470px; font-family: KR, JP; font-size: 38px; line-height: 1.4; white-space: nowrap; }
.info, #now { text-shadow: 0 0 6px #0C0814, 0 0 6px #0C0814, 0 0 14px #0C0814; }
.row { position: absolute; left: 255px; width: ${ROW_WIDTH}px; height: 166px; line-height: 166px; white-space: nowrap; isolation: isolate; }
.up { top: ${SLOT_TOPS[0] + 40}px; text-align: left; }
.down { top: ${SLOT_TOPS[1] + 40}px; text-align: right; }
.word { position: relative; display: inline-block; }
.read { position: absolute; top: 166px; left: 50%; transform: translateX(-50%); font-family: KR, JP; line-height: 1.3; }
#now span { margin-left: 28px; }
.row b { position: relative; display: inline-block; font-weight: 700; color: color-mix(in srgb, var(--part, #fff) 25%, #fff); }
.done b { color: var(--part, ${SUNG}); }
.row b::before { content: attr(data-ch); position: absolute; left: 0; top: 0; z-index: -1; color: #0C0814; -webkit-text-stroke: 10px #0C0814; }
.row .gap { width: 0.35em; }
.row .open { width: ${WORD_GAP}em; }
.row em { position: absolute; top: -34px; line-height: 1.2; text-align: center; font-style: normal; }
.row em b::before { -webkit-text-stroke-width: 8px; }
.count { position: absolute; top: 0; width: ${SLOT_X}px; height: ${HEIGHT}px; display: flex; }
.count b { width: 60px; box-sizing: border-box; padding-top: 505px; text-align: center; font-size: 56px; line-height: 70px; font-style: italic; background: #4B3A8073; }
.count.on b { background: #9673FF; }
.count.past b { background: #654DA8AA; }
</style></head><body>${panels.join("\n")}</body></html>`;
  return { html, height, seconds: a.seconds, shows, sweeps };
}

/** The one off-vocal track in a downloaded folder: the file the note names, else the plain mix rather than a stem or another key. */
export function chooseTrack(paths: string[], want: string): string | undefined {
  const audio = paths.filter((p) => /\.(wav|mp3|m4a|flac|ogg|aac)$/i.test(p));
  const name = (p: string) => p.split("/").at(-1)!;
  const plain = audio.filter((p) => /off.?vo|inst|karaoke|オフボ|オケ/i.test(name(p)) && !/[+＋±-]\s?\d|key|キー|stem|drum|ドラム|minus|no.?master|ハモ|chorus/i.test(p));
  const pool = want !== "" ? audio.filter((p) => name(p).includes(want)) : plain.length > 0 ? plain : audio.length === 1 ? audio : [];
  return pool.sort((x, y) => x.split("/").length - y.split("/").length || Number(/\.wav$/i.test(y)) - Number(/\.wav$/i.test(x)) || x.length - y.length)[0];
}

export const karaokeDir = (): string => join(defaultPaths().dataDir, "karaoke");

/** The backing already in the folder, named after the song's video id or title. */
async function keptBacking(song: Song, dir: string): Promise<string | undefined> {
  await mkdir(dir, { recursive: true });
  const have = (await readdir(dir)).find((f) => [song.id, song.title.normalize("NFC")].includes(f.normalize("NFC").replace(/\.[^.]+$/, "")));
  return have && join(dir, have);
}

/** What an address names. A MediaFire page tells its file's address, another one each time. Archives break off now and then, so it is asked three times. */
async function download(address: string, what: string, ms: number): Promise<Buffer<ArrayBuffer>> {
  const get = async (url: string) => {
    const { res } = await followPublic(url, { signal: AbortSignal.timeout(ms), headers: { "user-agent": "Mozilla/5.0 rhobot" } });
    if (!res.ok) throw new Error(`${what}: HTTP ${res.status}`);
    if (Number(res.headers.get("content-length") ?? 0) > MAX_BACKING_BYTES) throw new Error(`${what}: the download is over 1 GB`);
    return Buffer.from(await res.arrayBuffer());
  };
  for (let attempt = 1; ; attempt++) {
    try {
      const got = await get(address);
      if (!/(^|\.)mediafire\.com$/.test(new URL(address).hostname)) return got;
      const page = got.toString();
      const hidden = /data-scrambled-url="([^"]+)"/.exec(page)?.[1];
      const file = hidden === undefined ? /href="(https:\/\/download[^"]+)"/.exec(page)?.[1] : Buffer.from(hidden, "base64").toString();
      if (file === undefined) throw new Error(`${what}: the MediaFire page names no file`);
      return await get(file);
    } catch (e) {
      // Asked again, a missing or too large file is the same.
      if (attempt === 3 || /HTTP 4(?!29|08)|over 1 GB|names no file/.test((e as Error).message)) throw e;
      await new Promise((r) => setTimeout(r, (/HTTP 429/.test((e as Error).message) ? 30_000 : 2000) * attempt));
    }
  }
}

async function backingFile(song: Song, dir: string): Promise<string> {
  const have = await keptBacking(song, dir);
  if (have !== undefined) return have;
  if (song.backing === undefined) throw new Error("no backing track: give 반주 in the note or put the file in the backing folder");
  return soundFrom(song.backing, "backing", join(dir, song.id));
}

/** The song's published singing, each voice a file as long as the backing, so that both begin together. */
async function vocalFiles(song: Song, seconds: number, dir: string): Promise<string[]> {
  await mkdir(dir, { recursive: true });
  return Promise.all((song.vocals ?? []).map(async (named, i) => {
    const name = `${song.id}-${createHash("sha256").update(named).digest("hex").slice(0, 10)}`;
    const have = (await readdir(dir)).find((f) => f.startsWith(`${name}.`));
    const file = have ? join(dir, have) : await soundFrom(named, "보컬", join(dir, name));
    const own = durationOf(await ffmpeg(await inputOf(file)));
    if (own === undefined || Math.abs(own - seconds) > 0.1) throw new Error(`보컬 ${i + 1} is ${own}s long, the backing ${seconds}s: they do not begin together for sure`);
    return file;
  }));
}

/** Downloads a sound file, or the one of an archive that # names, to path with its format's ending. */
async function soundFrom(named: string, what: string, to: string): Promise<string> {
  const [address, part = ""] = named.split("#") as [string, string?];
  const url = new URL(address);
  if (/(^|\.)dropbox\.com$/.test(url.hostname)) url.searchParams.set("dl", "1");
  let bytes = await download(url.href, what, 600_000);
  if (bytes.subarray(0, 2).toString("latin1") === "PK") {
    const entries = readZip(bytes, "shift_jis");
    const want = decodeURIComponent(part);
    const path = chooseTrack(entries.map((e) => e.path), want);
    if (path === undefined) throw new Error(`${what}: which file? Name one after # in its address: ${entries.map((e) => e.path).slice(0, 30).join(", ")}`);
    bytes = Buffer.from(entries.find((e) => e.path === path)!.data);
  }
  const format = formatOf(bytes);
  if (format === undefined || format === "image") throw new Error(`${what}: the address gave no sound file (a page or a login?)`);
  const file = `${to}.${format}`;
  await writeFile(file, bytes);
  return file;
}

/** The voices of a song's tuning files, kept once downloaded. */
async function scoresOf(song: Song, dir: string): Promise<Note[][]> {
  await mkdir(dir, { recursive: true });
  const voices: Note[][] = [];
  for (const named of song.scores ?? []) {
    const [address, part = ""] = named.split("#") as [string, string?];
    const file = join(dir, `${song.id}-${createHash("sha256").update(address).digest("hex").slice(0, 10)}`);
    const kept = existsSync(file) ? await readFile(file) : undefined;
    const bytes = kept ?? (await download(address, "tuning file", 60_000));
    voices.push(...readScore(bytes, decodeURIComponent(part)));
    if (kept === undefined) await writeFile(file, bytes);
  }
  return voices;
}

async function lyricsFor(song: Song): Promise<LyricsItem[]> {
  const dir = join(karaokeDir(), "lyrics");
  if (song.lyrics !== undefined) return keptAnswer(dir, `get/${song.lyrics}`, () => askLyrics(`get/${song.lyrics}`));
  const q = `${song.title.replace(/【.*?】/g, "")} ${song.artist}`;
  return keptAnswer(dir, q, () => askLyrics(`search?q=${encodeURIComponent(q)}`));
}

async function askLyrics(asked: string): Promise<LyricsItem[]> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`https://lrclib.net/api/${asked}`, { signal: AbortSignal.timeout(30_000), headers: { "user-agent": "rhobot karaoke" } }).catch(() => undefined);
    const got = res?.ok ? ((await res.json().catch(() => undefined)) as unknown) : undefined;
    if (Array.isArray(got)) return got as LyricsItem[];
    if (typeof got === "object" && got !== null && "syncedLyrics" in got) return [got as LyricsItem];
    if (attempt === 3) throw new Error("lrclib did not answer");
    await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
  }
}

/** A small seeded generator (mulberry32): the same seed gives the same order. */
export function shuffled<T>(items: readonly T[], seed: number): T[] {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

const stamp = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

/** What goes under the video: chapters, then each song's original and backing with the credit its author asks for. */
export function descriptionOf(concept: string, songs: readonly { song: Song; at: number }[]): string {
  return [
    `보컬로이드 랜덤사비 노래방: ${concept}`, "",
    ...songs.map(({ song, at }) => `${stamp(at)} ${song.title} / ${song.maker ?? song.artist}`), "",
    ...songs.flatMap(({ song }) => [`${song.title} / ${song.maker ?? song.artist}`, `원곡 https://youtu.be/${song.id}`, ...(song.backing === undefined ? [] : [`반주 ${song.backing.split("#")[0]}`]), ...(song.credit === undefined ? [] : [song.credit]), ""]),
  ].join("\n");
}

/** fps and shrink: a check asks for fewer than FPS and a quarter of the size (openStudio), its sound unpacked (AAC takes FFmpeg a second for twenty); tenths of a second must stay whole frames. */
export type KaraokeOptions = { concept: string; count?: number; seed?: number; only?: string[]; fps?: number; shrink?: number; log?: (line: string) => void };
/** Where the songs' sound and lyrics come from and the video goes; the check gives its own, and a studio it opened while the lyrics are read. */
export type KaraokeSources = { studio: ReturnType<typeof openStudio>; backing: (song: Song) => Promise<string>; lyrics: (song: Song) => Promise<LyricsItem[]>; timing: (song: Song, backing: string, seconds: number, lines: Line[]) => Promise<Timing>; video: (song: Song, backing: string) => Promise<Backdrop | undefined>; out: string };

export async function makeKaraoke(concepts: Concept[], o: KaraokeOptions, given: Partial<KaraokeSources> = {}) {
  const concept = concepts.find((c) => c.name === o.concept);
  if (concept === undefined) throw new Error(`no concept "${o.concept}": ${concepts.map((c) => c.name).join(", ")}`);
  const log = o.log ?? (() => {});
  const [seed, fps] = [o.seed ?? 1, o.fps ?? FPS];
  const backing = given.backing ?? ((s: Song) => backingFile(s, join(karaokeDir(), "backing")));
  const lyrics = given.lyrics ?? lyricsFor;
  const timing = given.timing ?? (async (s: Song, file: string, seconds: number, lines: Line[]) => {
    const voices = await scoresOf(s, join(karaokeDir(), "score"));
    if (s.parts && s.parts.length !== voices.length) throw new Error(`파트 names ${s.parts.length} singers, the tuning files have ${voices.length} voices`);
    // Some seconds more than the chorus: the lines beside it help to place it.
    const singing = s.vocals && { files: await vocalFiles(s, seconds, join(karaokeDir(), "vocals")), from: Math.max(0, s.from + (s.shift ?? 0) - 12), to: Math.min(seconds, s.to + (s.shift ?? 0) + 12) };
    return timeLines(s, file, seconds, lines, s.readings ?? {}, voices, join(karaokeDir(), "timing"), log, singing);
  });
  const video = given.video ?? (async (s: Song, file: string) => (s.picture === "none" ? undefined : backdropOf(s.id, file, join(karaokeDir(), "video"), s.picture)));
  const missing = (o.only ?? []).filter((t) => !concept.songs.some((s) => s.title === t));
  if (missing.length > 0) throw new Error(`not in "${concept.name}": ${missing.join(", ")}`);
  // Which songs are used hangs on the note alone, not on what goes wrong today.
  const left_out: { title: string; why: string }[] = [];
  const ready: Song[] = [];
  for (const s of concept.songs.filter((x) => o.only === undefined || o.only.includes(x.title))) {
    const why = s.held ?? (s.backing === undefined && given.backing === undefined && (await keptBacking(s, join(karaokeDir(), "backing"))) === undefined ? "no backing track: give 반주" : undefined);
    if (why === undefined) ready.push(s);
    else left_out.push({ title: s.title, why });
  }
  const told = left_out.map((s) => `${s.title}: ${s.why}`).join("\n");
  if (o.only !== undefined && left_out.length > 0) throw new Error(`the note leaves these out:\n${told}`);
  if (ready.length === 0 || ready.length < (o.count ?? 0)) throw new Error(`${ready.length} songs of "${concept.name}" are ready${o.count === undefined ? "" : `, ${o.count} were asked for`}:\n${told}`);
  const order = shuffled(ready, seed).slice(0, o.count);
  const wrong: string[] = [];
  const cuts: { song: Song; file: string; behind?: Behind; timing: string; odd: string[]; guide: GuideNote[]; moved: number; start: number; seconds: number; lines: Line[]; beside: string[] }[] = [];
  // The lyrics are asked for together: one by one the waiting adds up.
  const asked = new Map(order.slice(0, 10).map((s) => [s, lyrics(s)]));
  for (const early of asked.values()) early.catch(() => {});
  for (const song of order) {
    try {
      const file = await backing(song);
      const length = durationOf(await ffmpeg(await inputOf(file)));
      if (length === undefined) throw new Error("the backing's length could not be read");
      const found = pickLyrics(await (asked.get(song) ?? lyrics(song)), length, song.title, song.scores !== undefined);
      if (found === undefined) throw new Error(`no timed lyrics for a track of ${Math.round(length)}s`);
      const shift = song.shift ?? 0;
      const { timing: times, unused } = giveTimes(found.lines, await timing(song, file, length, found.lines), (song.given ?? []).map(([word, from, to]): Given => [word, from - shift, to - shift]));
      const timed = applyTiming(found.lines, times);
      const lines = shifted(timed.lines, shift);
      const cut = chorusOf(song, lines, timed.moved + shift);
      if (cut === undefined) throw new Error("the lyrics have no line in the chorus");
      if (cut.start + cut.seconds > length + 1) throw new Error("the chorus runs past the backing's end");
      const reads = cut.lines.map((l) => times.lines[lines.indexOf(l)]!);
      const open = unused.map(([word, from, to]) => `시각 ${word}=${n2(from + shift)}-${n2(to + shift)} fits no word there that lacks a time`);
      // A 밀기 in the note says the place was checked.
      const loose = song.shift === undefined && reads.some((r) => r.by === "score") ? looseOf(times) : undefined;
      if (loose !== undefined) open.push(`the tuning file has no sure place in the backing: ${loose}. Check it and say how much later the backing runs with 밀기 (0 if it fits)`);
      const stray = reads.some((r) => r.by === "score") ? strayOf(times, shift) : undefined;
      if (stray !== undefined) open.push(stray);
      const gaps = cut.lines.flatMap((l, i) => gapsOf(found.lines[lines.indexOf(l)]!, reads[i]!, timed.moved));
      if (gaps.length > 0) open.push(`neither ${song.scores ? "a note of the tuning file nor" : "a tuning file (none is given) nor"} the voice times ${gaps.join(", ")}. Look first for another tuner's 조교 file that sings it (search the title with UST配布, VSQX, VPR, SVP) and add that voice with #목소리<n>; only when no file has it, measure 시각 <word>=<from>-<to>`);
      const backdrop = await video(song, file).catch((e: Error) => void open.push(e.message));
      if (open.length > 0) throw new Error(open.join("; "));
      const [noted, told] = (["score", "given"] as const).map((by) => reads.filter((r) => r.by === by).length) as [number, number];
      const odd = reads.flatMap((r) => r.odd ?? []).filter(([ch]) => /\p{Script=Han}/u.test(ch)).map(([ch, ours, sung]) => `${ch}: ${ours}, sung ${sung}`);
      // The melody of the words on the screen only: not the end of the line before them, nor the beginning of the one after.
      const [first, last] = [cut.lines[0]!.start, Math.max(...cut.lines.map((l) => l.end))];
      const guide = smoothed(guideLine((times.melody ?? []).map(([a, b, pitch]): GuideNote => [a + shift, b + shift, pitch]), first - 0.05, last), timed.slight.map(([a, b]) => [a + shift, b + shift] as const)).map(([a, b, pitch]): GuideNote => [a - cut.start, b - cut.start, pitch]);
      const voiced = cut.lines.length - noted - told;
      const at = cut.start - (backdrop?.later ?? 0);
      const crop = backdrop && (await barsOff(backdrop.file, at, cut.seconds));
      cuts.push({ song, file, ...(backdrop ? { behind: { file: backdrop.file, at, ...(crop ? { crop } : {}) } } : {}), odd, guide, timing: `of ${cut.lines.length} lines ${noted} by the tuning file, ${voiced} by the voice, ${told} by the note`, moved: n2(timed.moved), ...cut });
      log(`준비 ${song.title}: ${cut.lines.length}줄 중 ${noted}줄을 조교 파일에, ${voiced}줄을 목소리에, ${told}줄을 노트에 맞춤`);
    } catch (e) {
      wrong.push(`${song.title}: ${(e as Error).message}`);
      log(`오류 ${wrong.at(-1)}`);
    }
  }
  // All that is open is told at once, so the note is mended once.
  if (wrong.length > 0) throw new Error(`no video was made: ${wrong.length} of ${order.length} songs cannot be timed or fetched. Mend the note (보류 <why> leaves a song out).\n${wrong.join("\n")}`);

  const work = await mkdtemp(join(tmpdir(), "karaoke-"));
  try {
    // Each song begins while the one before it dies away.
    let at = FADE;
    const songs = cuts.map((c) => ({ song: c.song, at: n2((at += c.seconds - FADE) - c.seconds) }));
    const lead = (FADE - DISSOLVE) / 2;
    const sound = async (c: (typeof cuts)[number], i: number) => {
      const [wav, guide] = [join(work, `${i}.wav`), join(work, `${i}-guide.wav`)];
      await writeFile(guide, guideWav(c.guide, c.seconds));
      const mix = `[0:a]atrim=0:${c.seconds},loudnorm=I=-14:TP=-1.5,aresample=48000,aformat=channel_layouts=stereo,apad,atrim=0:${c.seconds}[band];[band][1:a]amix=inputs=2:normalize=0:duration=first,alimiter=limit=0.84:level=0,afade=t=in:d=${i === 0 ? 0.4 : `${FADE}:curve=qsin`},afade=t=out:st=${n2(c.seconds - FADE)}:d=${FADE}${i === cuts.length - 1 ? "" : ":curve=qsin"},atrim=0:${c.seconds}[out]`;
      made(wav, await ffmpeg(["-ss", String(c.start), ...(await inputOf(c.file)), ...(await inputOf(guide)), "-filter_complex", mix, "-map", "[out]", "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le", wav]));
    };
    // Not waited for here: the first clip's sound is made while the browser starts.
    const studio = given.studio ?? openStudio(fps, o.shrink);
    try {
      const left = [...cuts.entries()];
      /** The picture each clip ends with, for the one after it. */
      const ends = cuts.map(() => {
        let resolve!: (frame: Buffer) => void;
        return { promise: new Promise<Buffer>((r) => (resolve = r)), resolve };
      });
      // Three at a time: more share the same processor and end no sooner.
      const some = async () => {
        for (let next = left.shift(); next !== undefined; next = left.shift()) {
          const [i, c] = next;
          const [head, tail] = [i === 0 ? 0 : lead, i === cuts.length - 1 ? 0 : FADE - lead];
          const before = cuts[i - 1];
          const join_ = { ...(c.behind ? { behind: c.behind } : {}), ...(before?.behind ? { behindBefore: { ...before.behind, at: before.behind.at + before.seconds - (FADE - lead) } } : {}), from: Math.round(head * fps), to: Math.round((c.seconds - tail) * fps), over: DISSOLVE * fps, ...(i > 0 ? { after: ends[i - 1]!.promise } : {}), ...(tail > 0 ? { last: ends[i]!.resolve } : {}) };
          const sheet = clipSheet({ concept: concept.name, song: c.song, index: i, total: cuts.length, start: c.start, seconds: c.seconds, lines: c.lines, video: c.behind !== undefined });
          await Promise.all([studio.then((s) => s.film(sheet, join(work, `${i}.mp4`), join_)), sound(c, i)]);
          log(`${i + 1}/${cuts.length} ${c.song.title}`);
        }
      };
      await Promise.all([some(), some(), some()]);
    } finally {
      await studio.then((s) => s.close(), () => {});
    }
    await writeFile(join(work, "mp4.txt"), cuts.map((_, i) => `file '${i}.mp4'`).join("\n"));
    const sounds = (await Promise.all(cuts.map((_, i) => inputOf(join(work, `${i}.wav`))))).flat();
    const laid = `${songs.map((s, i) => `[${i + 1}:a]adelay=${Math.round(s.at * 1000)}:all=1[s${i}]`).join(";")};${songs.map((_, i) => `[s${i}]`).join("")}amix=inputs=${songs.length}:normalize=0,alimiter=limit=0.9:level=0[out]`;
    const out = join(given.out ?? join(karaokeDir(), "out"), `${concept.name.replace(/[/\\:]/g, "-")}-${seed}`);
    await rm(out, { recursive: true, force: true });
    await mkdir(out, { recursive: true });
    const video = join(out, "video.mp4");
    made(video, await ffmpeg(["-f", "concat", "-i", join(work, "mp4.txt"), ...sounds, "-filter_complex", laid, "-map", "0:v", "-map", "[out]", "-c:v", "copy", ...(o.shrink === undefined ? ["-c:a", "aac", "-b:a", "320k"] : ["-c:a", "alac"]), "-movflags", "+faststart", video]));
    await writeFile(join(out, "description.txt"), descriptionOf(concept.name, songs));
    const seconds = durationOf(await ffmpeg(["-i", video]));
    if (seconds === undefined || Math.abs(seconds - at) > 0.5) throw new Error(`the joined video is ${seconds}s long, not ${n2(at)}s`);
    return { video, description: join(out, "description.txt"), seconds: n2(at), fps, seed, songs: cuts.map((c, i) => ({ title: c.song.title, at: songs[i]!.at, ...(c.song.maker === undefined && /[ぁ-ヶ\p{Script=Han}]/u.test(c.song.artist) ? { unnamed: `${c.song.artist} is shown in Japanese: give 작곡` } : {}), timing: c.timing, guide: c.guide.length > 0 ? `${c.guide.length} notes` : "none: no tuning file that fits", moved: c.moved, ...(c.beside.length === 0 ? {} : { beside: c.beside }), ...(c.odd.length === 0 ? {} : { odd: c.odd }) })), left_out };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** The songs of a memory note, by its path in the shared memory. */
export async function songsOfNote(path: string): Promise<Concept[]> {
  const root = join(defaultPaths().dataDir, "memory");
  const file = resolve(root, path);
  const inside = relative(root, file);
  if (inside.startsWith("..") || isAbsolute(inside) || !file.endsWith(".md")) throw new Error(`not a memory note: ${path}`);
  return parseSongs(await readFile(file, "utf8"));
}
