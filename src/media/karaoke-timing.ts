/**
 * When each character of a song is sung, and how a Korean singer reads it, all on this machine (karaoke-lyrics.py).
 *
 * Written lyrics give at best the start of a line, a few tenths of a second off. So the singing itself is asked: the half-minute preview
 * Apple publishes of the song is found in the backing track by its sound, its voice is taken out, and the reading of each line is aligned to
 * that voice. Where the song has a tuning file (karaoke-score.ts), its notes time the lines, and the voice only tells where they lie in the backing.
 * What neither times has only the written line's place: gapsOf names it, and no video is made of it (karaoke.ts) until the note says when it is sung.
 * Results and what was fetched for them are kept by song, so the same note gives the same video.
 */
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { followPublic } from "../web/public-url.ts";
import { formatOf } from "./measure.ts";
import type { GuideNote } from "./karaoke-guide.ts";
import type { Note } from "./karaoke-score.ts";
import { uvRun } from "./uv.ts";
import { ffBinary } from "./video.ts";
import { vocalOf } from "./vocals.ts";

/** via: [time, share] where a character sung on several notes is part way through. ruby: the reading over this character and the `over - 1` after it. voice: which voice of the tuning files sings it alone. */
export type Glyph = { ch: string; start: number; end: number; voice?: number; via?: [number, number][]; ruby?: { kana: Glyph[]; over: number } };
/** A phrase of a line: its first character and its reading in Hangul. */
export type Phrase = [number, Glyph[]];
/** A letter of the Hangul reading, or っ, ん, ー as they are: the unit and the share of it where its sound begins, and those where it ends. */
type Syllable = [string, number, number, number, number];
/** A sung line: its glyphs with the time each is sung, and its phrases once it is read. */
export type Line = { start: number; end: number; glyphs: Glyph[]; phrases?: Phrase[] };
/** units: [from, to, how many morae] of characters read together. times are theirs [start, end, the start of each mora, null where no note begins with it, the notes at another pitch its sounds go on to], by the tuning file (by: "score"), the note (by: "given") or the voice. heard: what the voice says of a line the tuning file times, and how well it fits. odd: [characters, our reading, what the tuning file sings]. voices: the voice that sings each unit, null for several. */
export type Reading = { voices?: (number | null)[];units: [number, number, number][]; phrases: [number, Syllable[]][]; ruby?: [number, number, string][]; times?: ([number, number, (number | null)[]?, [number, number][]?] | null)[]; score?: number; heard?: [([number, number] | null)[], number]; by?: "score" | "given"; odd?: [string, string, string][] };
/** offset: where the preview lies in the backing, found with peak. moved: how much later than written the voice is, where the heard lines agree. melody: the tuning file's notes in the backing's time.
 * tuned: how the tuning file was laid on the backing. pairs: how many units the voice was asked for, how many of them agree on one shift, and that shift. band: [by how much, how far the sounds that set in there stand above a usual shift]; fits: how much later than that they set in with the notes too; quarters: how far each quarter of the song is off that. */
export type Timing = { lines: Reading[]; offset?: number; peak?: number; moved?: number; tuned?: { why?: string; by?: string; pairs?: [number, number, number]; band?: [number, number]; fits?: number[]; quarters?: number[] }; melody?: GuideNote[] };

const TEXT_PACKAGES = ["fugashi==1.5.2", "unidic-lite==1.0.8"];
const VOICE_PACKAGES = [...TEXT_PACKAGES, "numpy==2.2.6", "torch==2.11.0", "torchaudio==2.11.0", "soundfile==0.14.0"];
/** The found place of the preview stands out of all others by this many deviations when it is the same recording's band. */
const SURE_PEAK = 20;

export const ffmpeg = async (args: string[]): Promise<string> => {
  const bin = ffBinary("ffmpeg");
  if (bin === undefined) throw new Error("FFmpeg is not installed");
  return new Promise((resolve) => execFile(bin, ["-hide_banner", "-nostdin", ...args], { timeout: 600_000, maxBuffer: 20_000_000 }, (_e, _out, err) => resolve(String(err))));
};
/** The track as FFmpeg input: its demuxer is named and it may open no other file. */
export const inputOf = async (file: string): Promise<string[]> => {
  const head = Buffer.alloc(16);
  const h = await open(file);
  await h.read(head, 0, 16, 0).finally(() => h.close());
  const format = formatOf(head);
  if (format === undefined || format === "image") throw new Error(`not a sound file this opens: ${file}`);
  return ["-protocol_whitelist", "file", "-f", format, "-i", file];
};
export const made = (file: string, err: string) => {
  if (!existsSync(file)) throw new Error(`FFmpeg: ${err.trim().split("\n").slice(-3).join(" ")}`);
};

async function inJob<T>(work: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "karaoke-timing-"));
  try {
    return await work(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function lyricsPy(dir: string, lines: readonly Line[], readings: Record<string, string>, scores: readonly Note[][], packages: readonly string[], run = uvRun): Promise<Timing> {
  const args = { lines: lines.map((l) => ({ text: l.glyphs.map((g) => g.ch).join(""), start: l.start, end: l.end })), readings, scores };
  await writeFile(join(dir, "args.json"), JSON.stringify(args));
  const ran = await run(dir, "karaoke-lyrics.py", packages, 170_000);
  const got = await readFile(join(dir, "result.json"), "utf8").catch(() => undefined);
  if (got === undefined) throw new Error(`reading the lyrics broke: ${ran.err.trim().slice(-600)}`);
  return JSON.parse(got) as Timing;
}

/** How the lines are read, without their sound; with a tuning file also their times, laid where the written ones are. run: who runs the script (its checks have one that starts Python once for many). */
export const readLines = (lines: readonly Line[], readings: Record<string, string>, scores: readonly Note[][] = [], run = uvRun): Promise<Timing> => inJob((dir) => lyricsPy(dir, lines, readings, scores, TEXT_PACKAGES, run));

type Track = { trackId: number; trackName: string; artistName: string; trackTimeMillis: number; previewUrl?: string };
const plain = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[\s!?！？.・♪☆★'’"]/g, "");
/** A track's name without who sings it: a remix or another version keeps its mark and so its difference. */
export const bareTitle = (name: string): string => plain(name.replace(/【.*?】/g, "").replace(/\s*[（(]?(feat|with)\b.*$/i, ""));

/** The releases that may be this recording: its title, by its author; the closest length first. A backing may have a longer lead or tail than its release: whether the preview is in it, its sound tells. */
export function releasesOf(tracks: readonly Track[], song: { title: string; artist: string }, seconds: number): Track[] {
  const off = (t: Track) => Math.abs(t.trackTimeMillis / 1000 - seconds);
  return tracks
    .filter((t) => t.previewUrl !== undefined && plain(t.artistName).includes(plain(song.artist)) && bareTitle(t.trackName) === bareTitle(song.title) && off(t) < 45)
    .sort((a, b) => off(a) - off(b));
}

/** A search's answer, kept once it has something in it: catalogues change, and the same note must go on giving the same video. */
export async function keptAnswer<T>(dir: string, asked: string, ask: () => Promise<T[]>): Promise<T[]> {
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${createHash("sha256").update(asked).digest("hex").slice(0, 16)}.json`);
  if (existsSync(file)) return JSON.parse(await readFile(file, "utf8")) as T[];
  const got = await ask();
  if (got.length > 0) await writeFile(file, JSON.stringify(got));
  return got;
}

async function previewsOf(song: { title: string; artist: string }, seconds: number, store: string): Promise<Track[]> {
  const url = `https://itunes.apple.com/search?country=jp&entity=song&limit=25&term=${encodeURIComponent(`${song.title} ${song.artist}`)}`;
  const found = await keptAnswer(join(store, "releases"), url, async () => {
    const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`iTunes: HTTP ${res.status}`);
    return ((await res.json()) as { results: Track[] }).results;
  });
  return releasesOf(found, song, seconds);
}

/** The singing alone as its author published it, running with the backing from its first second, and the stretch of it to listen to. */
export type Singing = { files: string[]; from: number; to: number };

/** Times of the lines (given in the backing's time) by the song's published singing, or else by its preview; kept in store. */
export async function timeLines(song: { id: string; title: string; artist: string }, backing: string, seconds: number, lines: readonly Line[], readings: Record<string, string>, scores: readonly Note[][], store: string, log: (s: string) => void = () => {}, singing?: Singing): Promise<Timing> {
  await mkdir(store, { recursive: true });
  const script = await readFile(new URL("karaoke-lyrics.py", import.meta.url), "utf8");
  const tracks = singing ? [] : (await previewsOf(song, seconds, store)).slice(0, 3);
  // What it was timed by is part of it: a note that names the artist otherwise may find a preview where there was none.
  const key = createHash("sha256").update(JSON.stringify([script, backing, lines, readings, scores, singing ?? tracks.map((t) => t.trackId)])).digest("hex").slice(0, 16);
  const kept = join(store, `${song.id}-${key}.json`);
  if (existsSync(kept)) return JSON.parse(await readFile(kept, "utf8")) as Timing;
  let best: Timing | undefined;
  if (singing) best = await inJob(async (dir) => {
    const [band, voice, mix] = ["backing.wav", "vocals.wav", "excerpt.wav"].map((f) => join(dir, f)) as [string, string, string];
    await writeFile(join(dir, "published"), "");
    const wav = ["-ac", "1", "-ar", "44100", "-c:a", "pcm_s16le"];
    made(band, await ffmpeg([...(await inputOf(backing)), "-vn", ...wav, band]));
    const all = (n: number, out: string) => `${Array.from({ length: n }, (_, i) => `[${i}:a]`).join("")}amix=inputs=${n}:normalize=0,alimiter=limit=0.9:level=0${out}`;
    const cut = ["-ss", String(singing.from), "-to", String(singing.to)];
    const parts = (await Promise.all(singing.files.map(async (f) => [...cut, ...(await inputOf(f))]))).flat();
    made(voice, await ffmpeg([...parts, "-filter_complex", all(singing.files.length, "[out]"), "-map", "[out]", ...wav, voice]));
    // Each singer is heard alone too: who sings at the same time hides the other's words.
    if (singing.files.length > 1) await Promise.all(singing.files.map(async (f, i) => {
      const alone = join(dir, `singer${i}.wav`);
      made(alone, await ffmpeg([...cut, ...(await inputOf(f)), "-vn", ...wav, alone]));
    }));
    // With the band under it, it is found in the backing as a preview is.
    made(mix, await ffmpeg([...cut, ...(await inputOf(band)), ...(await inputOf(voice)), "-filter_complex", all(2, "[out]"), "-map", "[out]", ...wav, mix]));
    return lyricsPy(dir, lines, readings, scores, VOICE_PACKAGES);
  });
  for (const track of tracks) {
    const got = await inJob(async (dir) => {
      const { res } = await followPublic(track.previewUrl!, { signal: AbortSignal.timeout(60_000) });
      if (!res.ok) throw new Error(`preview: HTTP ${res.status}`);
      const file = join(dir, "preview");
      await writeFile(file, Buffer.from(await res.arrayBuffer()));
      const [mix, vocals] = [join(dir, "mix.wav"), join(store, `${track.trackId}.wav`)];
      made(mix, await ffmpeg([...(await inputOf(file)), "-vn", "-ac", "2", "-ar", "44100", "-c:a", "pcm_s16le", mix]));
      await copyFile(mix, join(dir, "excerpt.wav"));
      const band = join(dir, "backing.wav");
      made(band, await ffmpeg([...(await inputOf(backing)), "-vn", "-ac", "1", "-ar", "44100", "-c:a", "pcm_s16le", band]));
      if (!existsSync(vocals)) {
        log(`목소리 분리 ${song.title}`);
        await copyFile((await vocalOf(dir))["path"] as string, vocals);
      }
      await copyFile(vocals, join(dir, "vocals.wav"));
      return lyricsPy(dir, lines, readings, scores, VOICE_PACKAGES);
    });
    if ((got.peak ?? 0) > (best?.peak ?? 0)) best = got;
    if ((got.peak ?? 0) >= SURE_PEAK) break;
  }
  if (best === undefined || (best.peak ?? 0) < SURE_PEAK) {
    const read = await readLines(lines, readings, scores);
    best = { ...read, ...(best?.peak === undefined ? {} : { peak: best.peak }) };
  }
  await writeFile(kept, JSON.stringify(best));
  return best;
}

/** A character, with its reading, sung `by` seconds later. */
export const later = (g: Glyph, by: number): Glyph => ({
  ...g, start: g.start + by, end: g.end + by,
  ...(g.via ? { via: g.via.map(([t, share]): [number, number] => [t + by, share]) } : {}),
  ...(g.ruby ? { ruby: { ...g.ruby, kana: g.ruby.kana.map((k) => later(k, by)) } } : {}),
});

const HANGUL = 0xac00;
const isOpen = (ch: string) => /^[가-힣]$/.test(ch) && (ch.charCodeAt(0) - HANGUL) % 28 === 0;
/** The number of a syllable's vowel, without the glide before it (ㅑ is held as ㅏ). */
const vowelOf = (ch: string) => {
  const v = Math.floor(((ch.charCodeAt(0) - HANGUL) % 588) / 28);
  return ({ 2: 0, 3: 1, 6: 4, 7: 5, 9: 0, 12: 8, 14: 4, 15: 5, 16: 20, 17: 13 } as Record<number, number>)[v] ?? v;
};

/** Whether a note is long enough to be heard as a syllable. usual: how long a syllable of the line lasts. */
const isFull = (seconds: number, usual: number) => seconds >= 0.12 && seconds >= 0.7 * usual;

/**
 * A phrase's morae as Korean syllables. ん closes the syllable before it when both share a beat (산), and is a syllable of its own when the melody gives it
 * a note about as long as the others (자은고쿠나); ー likewise is the vowel again (테에제) or a dash. っ has no sound and always closes. noted: a note begins with it.
 * tied: the tuning file has no note for it: the second half of a long vowel is then written only where its note leaves time to hold it (쇼모힌, not 쇼우모우힌).
 * on: the further notes it is sung on: its vowel is written again for one as long as a syllable (だって on three notes is 다앗테).
 * usual: how long a syllable of the line lasts. All of it asks one thing: how many syllables do the notes leave time to sing?
 */
export function syllablesOf(morae: readonly (Glyph & { noted: boolean; tied?: boolean; on?: [number, number][] })[], usual: number): Glyph[] {
  const out: Glyph[] = [];
  const half = (via: Glyph["via"], from: number) => (via ?? []).map(([t, share]): [number, number] => [t, from + share / 2]);
  /** Two sounds in one syllable, filled half by each. */
  const joined = (last: Glyph, g: Glyph, ch: string): Glyph => ({ ...last, ch, end: g.end, via: [...half(last.via, 0), [last.end, 0.5], ...(g.start > last.end ? [[g.start, 0.5] as [number, number]] : []), ...half(g.via, 0.5)] });
  const full = (seconds: number) => isFull(seconds, usual);
  for (const [i, { noted, tied, on, ...g }] of morae.entries()) {
    const last = out.at(-1);
    const again = isOpen(g.ch) && !tied ? (on ?? []).filter(([from, to]) => full(to - from) && from - g.start >= 0.5 * usual) : [];
    if (again.length > 0) {
      // What closes the syllable without a note of its own shares the last of these.
      const next = morae[i + 1];
      const closes = next !== undefined && /[っん]/.test(next.ch) && !next.noted;
      const { via: _, ...plain } = g;
      out.push({ ...plain, end: again[0]![0] });
      for (const [k, [from, to]] of again.entries()) out.push({ ...plain, ch: String.fromCharCode(HANGUL + 11 * 588 + vowelOf(g.ch) * 28), start: from, end: again[k + 1]?.[0] ?? (closes ? (from + to) / 2 : to) });
      continue;
    }
    if (tied && last !== undefined && isOpen(last.ch) && /^[아이우에오]$/.test(g.ch) && g.end - last.start < 1.5 * usual) {
      const [v, w] = [vowelOf(last.ch), vowelOf(g.ch)];
      if (v === w || (v === 8 && w === 13) || (v === 5 && w === 20)) {
        out[out.length - 1] = joined(last, g, last.ch);
        continue;
      }
    }
    const lasts = g.end - g.start;
    const own = noted && last !== undefined && full(lasts) && last.end - last.start >= 0.5 * usual;
    // Before a vowel, y or w it is said as ㅇ: 싱와.
    const soft = /^[가-힣]$/.test(morae[i + 1]?.ch ?? "") && Math.floor((morae[i + 1]!.ch.charCodeAt(0) - HANGUL) / 588) === 11;
    if (g.ch === "ー") out.push({ ...g, ch: own && isOpen(last.ch) ? String.fromCharCode(HANGUL + 11 * 588 + vowelOf(last.ch) * 28) : "-" });
    else if (g.ch !== "ん" && g.ch !== "っ") out.push(g);
    else if (last !== undefined && isOpen(last.ch) && !(g.ch === "ん" && own)) {
      const close = g.ch === "っ" ? 19 : soft ? 21 : 4;
      out[out.length - 1] = joined(last, g, String.fromCharCode(last.ch.charCodeAt(0) + close));
    } else if (g.ch === "ん") out.push({ ...g, ch: own && !soft ? "은" : "응" });
  }
  return out;
}

const lettersIn = (line: Line, from: number, to: number) => line.glyphs.slice(from, to).map((g) => g.ch).join("").replace(/[^\p{L}\p{N}ー]/gu, "");
/** Where in the backing the units from..to (not included) of a line must lie: between their timed neighbours, or about where the line is written. */
function roomOf(line: Line, read: Reading, from: number, to: number, moved: number): [number, number] {
  const before = read.times?.slice(0, from).findLast((t) => t !== null);
  const after = read.times?.slice(to).find((t) => t !== null);
  return [before ? before[1] - 0.2 : line.start + moved - 3, after ? after[0] + 0.2 : line.end + moved + 3];
}

/** When the note itself says a word is sung: [the word, from, to] in seconds of the backing. */
export type Given = [string, number, number];

/** The timing with the note's own times put on words nothing else times, and those of them that found no such word. */
export function giveTimes(lines: readonly Line[], timing: Timing, given: readonly Given[]): { timing: Timing; unused: Given[] } {
  const reads = timing.lines.map((r) => ({ ...r, ...(r.times ? { times: [...r.times] } : {}) }));
  const unused = given.filter(([word, from, to]) => {
    const wanted = lettersIn({ start: 0, end: 0, glyphs: [...word].map((ch) => ({ ch, start: 0, end: 0 })) }, 0, Infinity);
    for (const [i, line] of lines.entries()) {
      const r = reads[i]!;
      for (let u = 0; u < r.units.length; u++) {
        let v = u + 1;
        while (v < r.units.length && lettersIn(line, r.units[u]![0], r.units[v - 1]![1]).length < wanted.length) v++;
        if (lettersIn(line, r.units[u]![0], r.units[v - 1]![1]) !== wanted || r.units.slice(u, v).some((_, k) => r.times?.[u + k]?.[2]?.some((t) => t !== null))) continue;
        const [lo, hi] = roomOf(line, r, u, v, timing.moved ?? 0);
        if (from < lo || to > hi) continue;
        if (r.times === undefined) [r.times, r.by] = [r.units.map(() => null), "given"];
        const each = (to - from) / r.units.slice(u, v).reduce((n, x) => n + x[2], 0);
        for (let w = u, at = from; w < v; w++) {
          const [start, morae] = [at, r.units[w]![2]];
          at += each * morae;
          r.times[w] = [start, at, Array.from({ length: morae }, (_, m) => start + m * each)];
        }
        return false;
      }
    }
    return true;
  });
  return { timing: { ...timing, lines: reads }, unused };
}

/**
 * The words of a line that nothing times, each with the stretch of the backing it must lie in and, where the voice was heard there, what it says.
 * A sound that goes on in the note before it (っ, ー, a vowel, one lone syllable) is no gap: that note times it.
 */
export function gapsOf(line: Line, read: Reading, moved = 0): string[] {
  const letters = read.phrases.flatMap(([, said]) => said);
  // Neither っんー nor a bare vowel: a sound that would have a note of its own.
  const firm = (u: number) => letters.filter(([ch, w]) => w === u && !/[っんー]/.test(ch) && !/^[아이우에오]$/.test(ch)).length;
  const latin = (u: number) => /[A-Za-z]/.test(lettersIn(line, read.units[u]![0], read.units[u]![1]));
  const lost = (u: number) => !(latin(u) ? read.times?.[u] : read.times?.[u]?.[2]?.some((t) => t !== null));
  const out: string[] = [];
  for (let u = 0; u < read.units.length; u++) {
    if (!lost(u)) continue;
    const from = u;
    while (u + 1 < read.units.length && lost(u + 1)) u++;
    const run = Array.from({ length: u + 1 - from }, (_, k) => from + k);
    if (!run.some(latin) && run.reduce((n, w) => n + read.units[w]![2], 0) < 3 && run.reduce((n, w) => n + firm(w), 0) < 2) continue;
    const [lo, hi] = roomOf(line, read, from, u + 1, moved);
    const heard = run.map((w) => read.heard?.[0][w]).filter((t) => t != null);
    out.push(`"${line.glyphs.slice(read.units[from]![0], read.units[u]![1]).map((g) => g.ch).join("")}" (somewhere in ${lo.toFixed(2)}-${hi.toFixed(2)}${heard.length > 0 ? `; the voice, fitting ${read.heard![1]}, says ${heard[0]![0]}-${heard.at(-1)![1]}` : ""})`);
  }
  return out;
}

/** Why it is not known where the tuning file lies in the backing; undefined when the voice says it and the band's own sounds confirm it, over the whole song. The band alone does not: it fits as well a beat off. */
export function looseOf(timing: Timing): string | undefined {
  const t = timing.tuned;
  if (t === undefined) return undefined;
  if (t.why !== undefined) return t.why;
  if (t.band === undefined) return "no published preview was found in the backing, so only the written times say where the tuning file begins";
  // As in tune() of karaoke-lyrics.py: with fewer, the written lines were followed.
  const [of, agree] = t.pairs ?? [0, 0];
  if (agree < 10 || agree < 0.4 * of) return `the preview holds too little singing to say it (${agree} of ${of} units agree), so it was laid by the written times, perhaps a beat off`;
  if (t.band[1] < 1) return `the backing's sounds do not set in with the tuning file's notes at ${t.band[0]}s (${t.band[1]}, at least 1 is sure)`;
  const off = t.quarters?.findIndex((q) => Math.abs(q) > 0.05) ?? -1;
  return off === -1 ? undefined : `quarter ${off + 1} of the tuning file runs ${t.quarters![off]}s off the rest`;
}

/** Why a 밀기 the note gives cannot be right: it puts the tuning file's notes between the backing's sounds. */
export function strayOf(timing: Timing, shift: number): string | undefined {
  const fits = timing.tuned?.fits;
  if (shift === 0 || fits === undefined || fits.some((f) => Math.abs(f - shift) <= 0.025)) return undefined;
  const near = [...fits].sort((a, b) => Math.abs(a - shift) - Math.abs(b - shift)).slice(0, 4).sort((a, b) => a - b);
  return `밀기 ${shift} puts the tuning file's notes where nothing sets in in the backing; near it they fit at 밀기 ${near.join(", ")}. Measure again which of these the singing says, against the notes of the 조교 file this line names`;
}

/** The lines with the times of a timing put on them. slight: where a sound turns to another pitch for less than a syllable, in the timing's seconds. */
export function applyTiming(lines: readonly Line[], timing: Timing): { lines: Line[]; moved: number; slight: [number, number][] } {
  const slight: [number, number][] = [];
  const heardAt = timing.lines.map((r) => (r.times?.some((t) => t !== null) ? r.times : undefined));
  const moved = timing.moved ?? 0;
  const out = lines.map((line, i): Line => {
    const { units, phrases, ruby, voices } = timing.lines[i]!;
    if (units.length === 0) return { ...line, phrases: [] };
    const voiced = (u: number) => (voices?.[u] == null ? {} : { voice: voices[u]! });
    const times = heardAt[i];
    /** The line with its readings, whose letters are filled by the clock of the characters under them: points of [time, share] through each unit. */
    const read = (glyphs: Glyph[], points: [number, number][][]): Line => {
      const at = (u: number, share: number): number => {
        const next = Math.max(1, points[u]!.findIndex((p) => p[1] >= share - 1e-9));
        const [[t0, s0], [t1, s1]] = [points[u]![next - 1]!, points[u]![next]!];
        return t0 + ((t1 - t0) * (share - s0)) / (s1 - s0);
      };
      const letter = ([ch, u, from, v, to]: Syllable): Glyph => {
        const via = u === v ? points[u]!.filter((p) => p[1] > from + 1e-6 && p[1] < to - 1e-6).map(([t, s]): [number, number] => [t, (s - from) / (to - from)]) : [];
        return { ch, start: at(u, from), end: at(v, to), ...voiced(u), ...(via.length > 0 ? { via } : {}) };
      };
      const own = [...glyphs];
      for (const [u, [from, to]] of units.entries()) for (let c = from; c < to; c++) own[c] = letter([own[c]!.ch, u, (c - from) / (to - from), u, (c - from + 1) / (to - from)]);
      for (const [from, to, kana] of ruby ?? []) {
        const u = units.findIndex((x) => x[0] === from);
        const cells = kana.match(/.[ぁぃぅぇぉゃゅょゎ]?/gu) ?? [];
        own[from] = { ...own[from]!, ruby: { over: to - from, kana: cells.map((ch, k) => letter([ch, u, k / cells.length, u, (k + 1) / cells.length])) } };
      }
      const noted = ([, u, from]: Syllable) => timing.lines[i]!.by === "score" && times?.[u]?.[2]?.[Math.round(from * units[u]![2])] != null;
      /** The notes a letter goes on to before the next one of its unit begins. */
      const onOf = ([, u, from]: Syllable): [number, number][] => {
        const [begins, m] = [times?.[u]?.[2] ?? [], Math.round(from * units[u]![2])];
        const next = begins.slice(m + 1).find((t) => t != null) ?? Infinity;
        return (times?.[u]?.[3] ?? []).filter(([t]) => t > (begins[m] ?? Infinity) && t < next);
      };
      const read = phrases.map(([from, said]) => [from, said.map((s, k) => ({ ...letter(s), on: onOf(s), noted: noted(s), tied: timing.lines[i]!.by === "score" && times?.[s[1]] != null && !noted(s) && (s[0] === "우" || said[k - 1]?.[1] === s[1]) }))] as const);
      // A note that holds two morae is one syllable's length, not two short ones.
      const lengths = read.flatMap(([, said]) => said.flatMap((g, k) => (/[っんー]/.test(g.ch) || g.tied ? [] : [(said.slice(k + 1).findLast((_, n, rest) => rest.slice(0, n + 1).every((x) => x.tied && !/[っんー]/.test(x.ch))) ?? g).end - g.start]))).sort((a, b) => a - b);
      const usual = lengths[lengths.length >> 1] ?? 0;
      slight.push(...read.flatMap(([, said]) => said.flatMap((g) => g.on.filter(([a, b]) => !isFull(b - a, usual)))));
      return { start: own[0]!.start, end: own.at(-1)!.end, glyphs: own, phrases: read.map(([from, said]): Phrase => [from, syllablesOf(said, usual)]) };
    };
    const total = units.reduce((n, u) => n + u[2], 0);
    const rate = Math.min(0.45, (line.end - line.start) / total);
    // Where each unit begins and ends: by the voice (a unit without letters of its own shares its neighbours' time), or by its share of the line.
    const spans: [number, number][] = [];
    let at = line.start + moved;
    for (const [u, unit] of units.entries()) {
      const own = times?.[u];
      const next = times?.slice(u + 1).find((t) => t != null);
      const from = own?.[0] ?? at;
      let to = times === undefined ? from + unit[2] * rate : next == null ? Math.max(own?.[1] ?? from, from + 0.12 * unit[2]) : next[0];
      if (times !== undefined && (!own || (next != null && times[u + 1] === null))) {
        // Units not heard share the time up to the next one that was (with the one before them), or go on at the line's pace, by their morae.
        const until = times.findIndex((t, k) => k > u && t !== null);
        const share = units.slice(u, until === -1 ? units.length : until).reduce((n, x) => n + x[2], 0);
        const notes = timing.lines[i]!.by === "score" && own && next != null && next[0] - own[1] > 0.08 * (share - unit[2]);
        // A note's end is known: the rest is theirs alone, if there is any.
        to = notes ? own[1] : next == null ? from + unit[2] * rate : from + ((next[0] - from) * unit[2]) / share;
      }
      // A rest is not filled. A note says when it ends; a heard character ends a little after its letters do.
      const [rest, tail] = timing.lines[i]!.by !== undefined ? [0.05, 0] : [0.35, 0.15];
      if (own && to - own[1] > rest) to = Math.max(own[1] + tail, Math.min(to, from + 0.12 * unit[2]));
      spans.push([from, Math.max(from, to)]);
      at = Math.max(from, to);
    }
    const glyphs = line.glyphs.map((g) => ({ ...g, start: spans[0]![0], end: spans[0]![0] }));
    let last = spans[0]![0];
    for (let c = 0, u = 0; c < glyphs.length; c++) {
      while (u < units.length && units[u]![1] <= c) u++;
      const unit = units[u];
      if (unit === undefined || c < unit[0]) glyphs[c] = { ...glyphs[c]!, start: last, end: last, ...voiced(Math.max(0, u - 1)) };
      else last = spans[u]![1];
    }
    return read(glyphs, spans.map(([from, to], u) => {
      const points: [number, number][] = [[from, 0]];
      for (const [m, t] of (times?.[u]?.[2] ?? []).entries()) if (m > 0 && t !== null && t > points.at(-1)![0] && t < to) points.push([t, m / units[u]![2]]);
      return [...points, [to, 1]];
    }));
  });
  return { lines: out, moved, slight };
}
