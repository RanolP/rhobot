/**
 * Random-chorus karaoke videos from a memory note, without a model: the note's songs of one concept are shuffled, each chorus is cut out of
 * its published off-vocal track, lyrics come from lrclib and their times from the singing itself (karaoke-timing.ts), and one clip per song
 * (karaoke-film.ts) is joined into a video with a description for YouTube. Lyrics are fetched for each run; they stay only in the finished picture.
 * The screen is laid out as Korean karaoke machines (TJ) show Japanese songs: two large rows, each with its reading in Hangul under it, and the
 * melody of the tuning file, or without one that of the published singing (karaoke-melody.ts), is played under the backing (karaoke-guide.ts).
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
 *
 * The steps lie in files of their own: what the note's addresses give (karaoke-sources.ts), one song's chorus with its times (karaoke-cut.ts), and the
 * clips and their sound in one video (karaoke-join.ts).
 */
import { readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { defaultPaths } from "../config/paths.ts";
import { cutSong, type Cut, type SongSources } from "./karaoke-cut.ts";
import type { openStudio } from "./karaoke-film.ts";
import { joinCuts } from "./karaoke-join.ts";
import { parseSongs, type Concept, type Song } from "./karaoke-lyrics.ts";
import { FPS } from "./karaoke-size.ts";
import { karaokeDir, keptBacking, noteSources } from "./karaoke-sources.ts";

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
/** Where the songs' sound and lyrics come from and the video goes; the check gives its own, and a studio of its own. */
export type KaraokeSources = SongSources & { studio: ReturnType<typeof openStudio>; out: string };

export async function makeKaraoke(concepts: Concept[], o: KaraokeOptions, given: Partial<KaraokeSources> = {}) {
  const concept = concepts.find((c) => c.name === o.concept);
  if (concept === undefined) throw new Error(`no concept "${o.concept}": ${concepts.map((c) => c.name).join(", ")}`);
  const log = o.log ?? (() => {});
  const [seed, fps] = [o.seed ?? 1, o.fps ?? FPS];
  const sources: SongSources = { ...noteSources(log), ...given };
  const missing = (o.only ?? []).filter((t) => !concept.songs.some((s) => s.title === t));
  if (missing.length > 0) throw new Error(`not in "${concept.name}": ${missing.join(", ")}`);
  // Which songs are used hangs on the note alone, not on what goes wrong today.
  const left_out: { title: string; why: string }[] = [];
  const ready: Song[] = [];
  for (const s of concept.songs.filter((x) => o.only === undefined || o.only.includes(x.title))) {
    const why = s.held ?? (s.backing === undefined && given.backing === undefined && (await keptBacking(s)) === undefined ? "no backing track: give 반주" : undefined);
    if (why === undefined) ready.push(s);
    else left_out.push({ title: s.title, why });
  }
  const told = left_out.map((s) => `${s.title}: ${s.why}`).join("\n");
  if (o.only !== undefined && left_out.length > 0) throw new Error(`the note leaves these out:\n${told}`);
  if (ready.length === 0 || ready.length < (o.count ?? 0)) throw new Error(`${ready.length} songs of "${concept.name}" are ready${o.count === undefined ? "" : `, ${o.count} were asked for`}:\n${told}`);
  const order = shuffled(ready, seed).slice(0, o.count);
  const wrong: string[] = [];
  const cuts: Cut[] = [];
  // The lyrics are asked for together: one by one the waiting adds up.
  const asked = new Map(order.slice(0, 10).map((s) => [s, sources.lyrics(s)]));
  for (const early of asked.values()) early.catch(() => {});
  for (const song of order) {
    try {
      cuts.push(await cutSong(song, { ...sources, lyrics: (s) => asked.get(s) ?? sources.lyrics(s) }, log));
    } catch (e) {
      wrong.push(`${song.title}: ${(e as Error).message}`);
      log(`오류 ${wrong.at(-1)}`);
    }
  }
  // All that is open is told at once, so the note is mended once.
  if (wrong.length > 0) throw new Error(`no video was made: ${wrong.length} of ${order.length} songs cannot be timed or fetched. Mend the note (보류 <why> leaves a song out).\n${wrong.join("\n")}`);

  const out = join(given.out ?? join(karaokeDir(), "out"), `${concept.name.replace(/[/\\:]/g, "-")}-${seed}`);
  const { video, starts, raised, seconds } = await joinCuts(concept.name, cuts, out, { fps, shrink: o.shrink, loudness: o.loudness, studio: given.studio, log });
  const description = join(out, "description.txt");
  await writeFile(description, descriptionOf(concept.name, cuts.map((c, i) => ({ song: c.song, at: starts[i]! }))));
  return { video, description, seconds, fps, seed, songs: cuts.map((c, i) => ({ title: c.song.title, at: starts[i]!, ...(c.song.maker === undefined && /[ぁ-ヶ\p{Script=Han}]/u.test(c.song.artist) ? { unnamed: `${c.song.artist} is shown in Japanese: give 작곡` } : {}), timing: c.timing, guide: c.guide.length > 0 ? `${c.guide.length} notes by the ${c.song.scores === undefined && c.song.vocals !== undefined ? "singing" : "tuning file"}, raised ${raised[i]} dB` : "none: neither a tuning file that fits nor 보컬", moved: c.moved, ...(c.beside.length === 0 ? {} : { beside: c.beside }), ...(c.odd.length === 0 ? {} : { odd: c.odd }) })), left_out };
}

/** The songs of a memory note, by its path in the shared memory. */
export async function songsOfNote(path: string): Promise<Concept[]> {
  const root = join(defaultPaths().dataDir, "memory");
  const file = resolve(root, path);
  const inside = relative(root, file);
  if (inside.startsWith("..") || isAbsolute(inside) || !file.endsWith(".md")) throw new Error(`not a memory note: ${path}`);
  return parseSongs(await readFile(file, "utf8"));
}
