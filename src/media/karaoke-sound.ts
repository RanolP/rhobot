/** The sound of one clip of a karaoke video: the backing at one level for every song, the melody faint under it, and its fade into the next. */
import { writeFile } from "node:fs/promises";
import type { Cut } from "./karaoke-cut.ts";
import { guideWav } from "./karaoke-guide.ts";
import { n2 } from "./karaoke-sheet.ts";
import { ffmpeg, inputOf, made } from "./karaoke-timing.ts";

/** Seconds a song dies away in while the next one comes up. */
export const FADE = 2.2;

/** Writes a cut's sound to `${to}.wav`. loudness: the filter that brings a backing to its level. */
export async function clipSound(c: Pick<Cut, "file" | "guide" | "start" | "seconds">, to: string, { first, last, loudness = "loudnorm=I=-14:TP=-1.5" }: { first: boolean; last: boolean; loudness?: string | undefined }): Promise<string> {
  const [wav, guide] = [`${to}.wav`, `${to}-guide.wav`];
  await writeFile(guide, guideWav(c.guide, c.seconds));
  const mix = `[0:a]atrim=0:${c.seconds},${loudness},aresample=48000,aformat=channel_layouts=stereo,apad,atrim=0:${c.seconds}[band];[band][1:a]amix=inputs=2:normalize=0:duration=first,alimiter=limit=0.84:level=0,afade=t=in:d=${first ? 0.4 : `${FADE}:curve=qsin`},afade=t=out:st=${n2(c.seconds - FADE)}:d=${FADE}${last ? "" : ":curve=qsin"},atrim=0:${c.seconds}[out]`;
  made(wav, await ffmpeg(["-ss", String(c.start), ...(await inputOf(c.file)), ...(await inputOf(guide)), "-filter_complex", mix, "-map", "[out]", "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le", wav]));
  return wav;
}
