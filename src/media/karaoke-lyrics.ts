// What a karaoke note says of its songs (its lines are described in karaoke.ts), and the timed lyrics of lrclib: read, chosen, and cut to a chorus.
import { bareTitle, later, type Given, type Glyph, type Line, type Phrase } from "./karaoke-timing.ts";

/** A singer of a song with several, and the colour of what they sing alone. */
export type Part = { name: string; color: string };
export type Song = { parts?: Part[]; id: string; title: string; korean?: string; artist: string; maker?: string; from: number; to: number; backing?: string; scores?: string[]; vocals?: string[]; lyrics?: number; picture?: number | "none"; shift?: number; readings?: Record<string, string>; given?: Given[]; held?: string; credit?: string };
export type Concept = { name: string; songs: Song[] };
export type LyricsItem = { trackName?: string; duration?: number; hasWordSync?: boolean; syncedLyrics?: string | null; lyricsfile?: string | null };

/** Seconds of backing heard before the first word: the one before fading into it, the title card, then the first rows with a count of four. */
const LEAD = 6.4;
/** Seconds of backing after the last word, the last FADE (karaoke.ts) of them dying away: a chorus that stops with its last word sounds cut off. */
const TAIL = 2.8;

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
export const shifted = (lyrics: Line[], by: number): Line[] => lyrics.map((l) => ({ start: l.start + by, end: l.end + by, glyphs: l.glyphs.map((g) => later(g, by)), ...(l.phrases ? { phrases: l.phrases.map(([from, said]): Phrase => [from, said.map((g) => later(g, by))]) } : {}) }));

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
