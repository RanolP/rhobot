/** The sound of one clip of a karaoke video: the backing at one level for every song, the melody under it, raised where the backing would hide it, and its fade into the next. */
import { readFile, rm, writeFile } from "node:fs/promises";
import type { Cut } from "./karaoke-cut.ts";
import { guideWav, raisedOver, RATE } from "./karaoke-guide.ts";
import { n2 } from "./round.ts";
import { ffmpeg, inputOf, made } from "./ff-run.ts";

/** Seconds a song dies away in while the next one comes up. */
export const FADE = 2.2;

/** A sound's samples, all channels in one; input: FFmpeg's arguments for it. raw is the file they pass through. */
export async function samplesOf(input: string[], rate: number, raw: string): Promise<Float32Array> {
  made(raw, await ffmpeg([...input, "-vn", "-ac", "1", "-ar", String(rate), "-c:a", "pcm_f32le", "-f", "f32le", raw]));
  const bytes = await readFile(raw);
  await rm(raw);
  return new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
}

/** Writes a cut's sound to `${to}.wav`. loudness: the filter that brings a backing to its level. raised: by how many dB the melody was raised over the backing, on the average. */
export async function clipSound(c: Pick<Cut, "file" | "guide" | "start" | "seconds">, to: string, { first, last, loudness = "loudnorm=I=-14:TP=-1.5" }: { first: boolean; last: boolean; loudness?: string | undefined }): Promise<{ wav: string; raised: number }> {
  const [wav, guide, band] = [`${to}.wav`, `${to}-guide.wav`, `${to}-band.wav`];
  made(band, await ffmpeg(["-ss", String(c.start), ...(await inputOf(c.file)), "-af", `atrim=0:${c.seconds},${loudness},aresample=48000,aformat=channel_layouts=stereo,apad,atrim=0:${c.seconds}`, "-ar", "48000", "-c:a", "pcm_f32le", band]));
  const raise = c.guide.length === 0 ? [] : raisedOver(c.guide, c.seconds, await samplesOf(["-i", band], RATE, `${to}.raw`));
  await writeFile(guide, guideWav(c.guide, c.seconds, raise));
  const mix = `[0:a][1:a]amix=inputs=2:normalize=0:duration=first,alimiter=limit=0.84:level=0,afade=t=in:d=${first ? 0.4 : `${FADE}:curve=qsin`},afade=t=out:st=${n2(c.seconds - FADE)}:d=${FADE}${last ? "" : ":curve=qsin"},atrim=0:${c.seconds}[out]`;
  made(wav, await ffmpeg(["-i", band, "-i", guide, "-filter_complex", mix, "-map", "[out]", "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le", wav]));
  return { wav, raised: Math.round(raise.reduce((n, x) => n + x, 0) / Math.max(1, raise.length)) };
}
