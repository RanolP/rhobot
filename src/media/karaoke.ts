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
import { FPS, openStudio, type Behind } from "./karaoke-film.ts";
import { guideLine, guideWav, smoothed, type GuideNote } from "./karaoke-guide.ts";
import { chorusOf, parseSongs, pickLyrics, shifted, type Concept, type LyricsItem, type Song } from "./karaoke-lyrics.ts";
import { backdropOf, barsOff, type Backdrop } from "./karaoke-picture.ts";
import { readScore, type Note } from "./karaoke-score.ts";
import { clipSheet, n2 } from "./karaoke-sheet.ts";
import { applyTiming, ffmpeg, gapsOf, giveTimes, inputOf, keptAnswer, looseOf, made, strayOf, timeLines, type Given, type Line, type Timing } from "./karaoke-timing.ts";
import { formatOf } from "./measure.ts";

/** Seconds a song dies away in while the next one comes up. */
const FADE = 2.2;
/** The pictures change over in the middle of that, faster: two screens of text over each other cannot be read. */
const DISSOLVE = 1;
const MAX_BACKING_BYTES = 1_000_000_000;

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

/** fps and shrink: a check asks for fewer than FPS and a quarter of the size (openStudio), its sound unpacked (AAC takes FFmpeg a second for twenty); tenths of a second must stay whole frames. loudness: the filter that brings a backing to its level; loudnorm, for any backing, takes as long as the rest of a rough film, so a check of a plain tone may give a quicker one. */
export type KaraokeOptions = { concept: string; count?: number; seed?: number; only?: string[]; fps?: number; shrink?: number; loudness?: string; log?: (line: string) => void };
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
      const mix = `[0:a]atrim=0:${c.seconds},${o.loudness ?? "loudnorm=I=-14:TP=-1.5"},aresample=48000,aformat=channel_layouts=stereo,apad,atrim=0:${c.seconds}[band];[band][1:a]amix=inputs=2:normalize=0:duration=first,alimiter=limit=0.84:level=0,afade=t=in:d=${i === 0 ? 0.4 : `${FADE}:curve=qsin`},afade=t=out:st=${n2(c.seconds - FADE)}:d=${FADE}${i === cuts.length - 1 ? "" : ":curve=qsin"},atrim=0:${c.seconds}[out]`;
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
