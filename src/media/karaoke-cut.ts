/** One song's part of a karaoke video (karaoke.ts): its chorus, every line of it timed, or an error that says all the note leaves open. */
import { durationOf } from "./ff-input.ts";
import type { Behind } from "./karaoke-size.ts";
import { guideLine, smoothed, type GuideNote } from "./karaoke-guide.ts";
import { chorusOf, pickLyrics, shifted, type LyricsItem, type Song } from "./karaoke-lyrics.ts";
import { barsOff, type Backdrop } from "./karaoke-picture.ts";
import { n2 } from "./round.ts";
import { ffmpeg, inputOf } from "./ff-run.ts";
import type { Given, Line, Timing } from "./karaoke-lines.ts";
import { applyTiming, gapsOf, giveTimes, looseOf, strayOf } from "./karaoke-timing.ts";

export type SongSources = { backing: (song: Song) => Promise<string>; lyrics: (song: Song) => Promise<LyricsItem[]>; timing: (song: Song, backing: string, seconds: number, lines: Line[]) => Promise<Timing>; video: (song: Song, backing: string) => Promise<Backdrop | undefined> };
/** start and seconds are of the backing in file; guide counts from the cut's beginning. */
export type Cut = { song: Song; file: string; behind?: Behind; timing: string; odd: string[]; guide: GuideNote[]; moved: number; start: number; seconds: number; lines: Line[]; beside: string[] };

export async function cutSong(song: Song, { backing, lyrics, timing, video }: SongSources, log: (line: string) => void = () => {}): Promise<Cut> {
  const file = await backing(song);
  const length = durationOf(await ffmpeg(await inputOf(file)));
  if (length === undefined) throw new Error("the backing's length could not be read");
  const found = pickLyrics(await lyrics(song), length, song.title, song.scores !== undefined);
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
  log(`준비 ${song.title}: ${cut.lines.length}줄 중 ${noted}줄을 조교 파일에, ${voiced}줄을 목소리에, ${told}줄을 노트에 맞춤`);
  return { song, file, ...(backdrop ? { behind: { file: backdrop.file, at, ...(crop ? { crop } : {}) } } : {}), odd, guide, timing: `of ${cut.lines.length} lines ${noted} by the tuning file, ${voiced} by the voice, ${told} by the note`, moved: n2(timed.moved), ...cut };
}
