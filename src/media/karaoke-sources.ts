/** What a song's line in the note gives a karaoke video (karaoke.ts): its backing, tuning files and lyrics, downloaded once and kept under the data folder. */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { defaultPaths } from "../config/paths.ts";
import { readZip } from "../mcp/drive-unzip.ts";
import { followPublic } from "../web/public-url.ts";
import { durationOf } from "./frames.ts";
import type { SongSources } from "./karaoke-cut.ts";
import type { GuideNote } from "./karaoke-guide.ts";
import type { LyricsItem, Song } from "./karaoke-lyrics.ts";
import { melodyOf, VOICE_RATE } from "./karaoke-melody.ts";
import { backdropOf } from "./karaoke-picture.ts";
import { readScore, type Note } from "./karaoke-score.ts";
import { ffmpeg, inputOf } from "./ff-run.ts";
import type { Timing } from "./karaoke-lines.ts";
import { samplesOf } from "./karaoke-sound.ts";
import { inJob, timeLines, type Singing } from "./karaoke-timing.ts";
import { keptAnswer } from "./kept-answer.ts";
import { formatOf } from "./measure.ts";

const MAX_BACKING_BYTES = 1_000_000_000;

export const noteSources = (log: (line: string) => void): SongSources => ({
  backing: backingFile,
  lyrics: lyricsFor,
  timing: async (s, file, seconds, lines) => {
    const voices = await scoresOf(s, join(karaokeDir(), "score"));
    if (s.parts && s.parts.length !== voices.length) throw new Error(`파트 names ${s.parts.length} singers, the tuning files have ${voices.length} voices`);
    // Some seconds more than the chorus: the lines beside it help to place it.
    const singing = s.vocals && { files: await vocalFiles(s, seconds, join(karaokeDir(), "vocals")), from: Math.max(0, s.from + (s.shift ?? 0) - 12), to: Math.min(seconds, s.to + (s.shift ?? 0) + 12) };
    const timed = await timeLines(s, file, seconds, lines, s.readings ?? {}, voices, join(karaokeDir(), "timing"), log, singing);
    return singing && voices.length === 0 ? { ...timed, melody: await sungMelody(singing, timed) } : timed;
  },
  video: async (s, file) => (s.picture === "none" ? undefined : backdropOf(s.id, file, join(karaokeDir(), "video"), s.picture)),
});

/** The one off-vocal track in a downloaded folder: the file the note names, else the plain mix rather than a stem or another key. */
export function chooseTrack(paths: string[], want: string): string | undefined {
  const audio = paths.filter((p) => /\.(wav|mp3|m4a|flac|ogg|aac)$/i.test(p));
  const name = (p: string) => p.split("/").at(-1)!;
  const plain = audio.filter((p) => /off.?vo|inst|karaoke|オフボ|オケ/i.test(name(p)) && !/[+＋±-]\s?\d|key|キー|stem|drum|ドラム|minus|no.?master|ハモ|chorus/i.test(p));
  const pool = want !== "" ? audio.filter((p) => name(p).includes(want)) : plain.length > 0 ? plain : audio.length === 1 ? audio : [];
  return pool.sort((x, y) => x.split("/").length - y.split("/").length || Number(/\.wav$/i.test(y)) - Number(/\.wav$/i.test(x)) || x.length - y.length)[0];
}

export const karaokeDir = (): string => join(defaultPaths().dataDir, "karaoke");
const backingDir = (): string => join(karaokeDir(), "backing");

/** The backing already in the folder, named after the song's video id or title. */
export async function keptBacking(song: Song): Promise<string | undefined> {
  const dir = backingDir();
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

async function backingFile(song: Song): Promise<string> {
  const have = await keptBacking(song);
  if (have !== undefined) return have;
  if (song.backing === undefined) throw new Error("no backing track: give 반주 in the note or put the file in the backing folder");
  return soundFrom(song.backing, "backing", join(backingDir(), song.id));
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

/** The melody of the published singing, in the backing's time: of its first voice, and of another one only where those before it rest. */
async function sungMelody(singing: Singing, timing: Timing): Promise<GuideNote[]> {
  const onsets = timing.lines.flatMap((l) => (l.times ?? []).flatMap((t) => (t === null ? [] : [t[0], ...(t[2] ?? []).filter((m) => m !== null)]))).map((t) => t - singing.from);
  const voices = await inJob((dir) => Promise.all(singing.files.map(async (f, i) => melodyOf(await samplesOf(["-ss", String(singing.from), "-to", String(singing.to), ...(await inputOf(f))], VOICE_RATE, join(dir, `${i}.raw`)), onsets))));
  return voices
    .reduce<GuideNote[]>((all, own) => [...all, ...own.filter(([a, b]) => !all.some(([c, d]) => a < d && b > c))], [])
    .map(([a, b, pitch]): GuideNote => [a + singing.from, b + singing.from, pitch])
    .sort((a, b) => a[0] - b[0]);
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
