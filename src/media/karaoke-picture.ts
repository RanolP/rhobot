/**
 * The song's own video behind the words: fetched small once, and laid on the backing by what both have in common, the band's lowest and highest sounds,
 * where hardly any singing lies.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { miseExec } from "../config/commands.ts";
import { inputOf } from "./ff-run.ts";
import { ffBinary } from "./ff.ts";
import { keptAnswer } from "./kept-answer.ts";

/** A video file and how much later than it the backing runs, in seconds. */
export type Backdrop = { file: string; later: number };

/** FFmpeg's input for such a file: its demuxer is named and it may open no other file. */
export const videoInput = (file: string): string[] => ["-protocol_whitelist", "file", "-f", "mov", "-i", file];

const ran = (cmd: string, args: string[], timeout: number): Promise<{ failed: boolean; out: Buffer; err: string }> =>
  new Promise((resolve) => execFile(cmd, args, { timeout, maxBuffer: 200_000_000, encoding: "buffer" }, (e, out, err) => resolve({ failed: e !== null, out, err: err.toString() })));

/** The video, no taller than 360 lines, kept once fetched. */
export async function fetchVideo(id: string, dir: string): Promise<string> {
  const file = join(dir, `${id}.mp4`);
  if (existsSync(file)) return file;
  await mkdir(dir, { recursive: true });
  const tool = miseExec("yt-dlp");
  if (tool === undefined) throw new Error("the video: mise is not installed, so yt-dlp cannot be run");
  const part = join(dir, `${id}.${process.pid}.part.mp4`);
  const got = await ran(tool.cmd, [...tool.args, "--ignore-config", "--no-playlist", "--js-runtimes", `node:${process.execPath}`, "-f", "18/b[height<=360][ext=mp4]", "-o", part, `https://www.youtube.com/watch?v=${id}`], 150_000);
  if (got.failed || !existsSync(part)) {
    await rm(part, { force: true });
    throw new Error(`the video could not be fetched: ${got.err.split("\n").filter((l) => l.startsWith("ERROR")).join(" ").slice(0, 300) || "yt-dlp did not end in time"}`);
  }
  await rename(part, file);
  return file;
}

/** FFmpeg's crop for the part of the picture that a stretch of the video uses, where black bars stand around it. */
export async function barsOff(file: string, at: number, seconds: number): Promise<string | undefined> {
  const { err } = await ran(ffBinary("ffmpeg")!, ["-hide_banner", "-nostdin", "-ss", String(Math.max(0, at)), "-t", String(seconds), ...videoInput(file), "-an", "-vf", "fps=2,cropdetect=limit=24:round=2:reset=0:skip=0", "-f", "null", "-"], 60_000);
  const [, w, h, x, y] = [...err.matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)].at(-1) ?? [];
  const [, W, H] = /Video:.*? (\d{2,5})x(\d{2,5})/.exec(err) ?? [];
  const share = (Number(w) * Number(h)) / (Number(W) * Number(H));
  // A picture nearly black all through says nothing of its frame.
  return share >= 0.35 && share < 0.98 ? `crop=${w}:${h}:${x}:${y}` : undefined;
}

/** Steps a second in which the sounds are compared. */
const RATE = 100;
/** Samples a second of the bass. */
const WAVE = 2000;
/** How suddenly the band's low and high sounds set in, step by step, each evened to a deviation of one; and the bass itself. */
async function onsets(input: string[]): Promise<Float32Array[]> {
  const hz = 16_000;
  const { out, err } = await ran(ffBinary("ffmpeg")!, ["-hide_banner", "-nostdin", "-loglevel", "error", ...input, "-vn", "-filter_complex", `[0:a]aresample=${hz},aformat=channel_layouts=mono,asplit[a][b];[a]lowpass=f=160,lowpass=f=160[low];[b]highpass=f=5500,highpass=f=5500[high];[low][high]join=inputs=2:channel_layout=stereo[out]`, "-map", "[out]", "-f", "f32le", "-"], 120_000);
  if (out.length === 0) throw new Error(`FFmpeg: ${err.trim().slice(-300)}`);
  const samples = new Float32Array(out.buffer.slice(out.byteOffset, out.byteOffset + (out.length - (out.length % 8))));
  const step = hz / RATE;
  const every = hz / WAVE;
  const wave = Float32Array.from({ length: Math.floor(samples.length / 2 / every) }, (_, k) => samples[k * every * 2]!);
  return [...[0, 1].map((side) => {
    const rises = new Float32Array(Math.floor(samples.length / 2 / step));
    let before = 0;
    for (let n = 0; n < rises.length; n++) {
      let sum = 0;
      for (let k = 0; k < step; k++) sum += samples[(n * step + k) * 2 + side]! ** 2;
      const loud = Math.log(1e-7 + sum / step);
      rises[n] = n === 0 ? 0 : Math.max(0, loud - before);
      before = loud;
    }
    const mean = rises.reduce((a, b) => a + b, 0) / rises.length;
    const spread = Math.sqrt(rises.reduce((a, b) => a + (b - mean) ** 2, 0) / rises.length) || 1;
    return rises.map((v) => (v - mean) / spread);
  }), wave];
}

/** How much later the backing runs than the video, how alike their bass is there, and at the next best place. */
export async function placeOf(video: string, backing: string): Promise<{ later: number; alike: number; next: number }> {
  const [a, b] = await Promise.all([onsets(videoInput(video)), onsets(await inputOf(backing))]);
  const most = 40 * RATE;
  const fits = new Float32Array(2 * most + 1);
  for (let lag = -most; lag <= most; lag++) {
    let sum = 0;
    let n = 0;
    for (const side of [0, 1]) {
      const [x, y] = [a[side]!, b[side]!];
      const to = Math.min(x.length, y.length - lag);
      for (let i = Math.max(0, -lag); i < to; i++) sum += x[i]! * y[i + lag]!;
      n = Math.max(n, to - Math.max(0, -lag));
    }
    fits[lag + most] = n < 30 * RATE ? 0 : sum / (2 * n);
  }
  // A bar earlier or later fits nearly as well by its beats: of the best places the one is taken where the bass runs wave on wave.
  const left = Float32Array.from(fits);
  const places = Array.from({ length: 6 }, () => {
    const at = left.indexOf(Math.max(...left));
    left.fill(-1, Math.max(0, at - 8), at + 9);
    return { later: (at - most) / RATE, alike: alike(a[2]!, b[2]!, ((at - most) * WAVE) / RATE) };
  }).sort((x, y) => y.alike - x.alike);
  return { later: places[0]!.later, alike: places[0]!.alike, next: places[1]!.alike };
}

/** How alike two waves are, from 0 to 1, when the second runs about `lag` samples later. */
function alike(x: Float32Array, y: Float32Array, lag: number): number {
  let best = 0;
  for (let l = lag - WAVE / 40; l <= lag + WAVE / 40; l++) {
    let [xy, xx, yy] = [0, 0, 0];
    // Every third sample: the bass was cut at 160 Hz, so hardly anything of it lies between them.
    for (let i = Math.max(0, -l), to = Math.min(x.length, y.length - l); i < to; i += 3) {
      const [p, q] = [x[i]!, y[i + l]!];
      xy += p * q;
      xx += p * p;
      yy += q * q;
    }
    best = Math.max(best, Math.abs(xy) / Math.sqrt(xx * yy || 1));
  }
  return best;
}

/** The song's video and its place, or an error that says what the note can do about it. */
export async function backdropOf(id: string, backing: string, dir: string, given?: number): Promise<Backdrop> {
  const file = await fetchVideo(id, dir);
  if (given !== undefined) return { file, later: given };
  const [place] = await keptAnswer(dir, JSON.stringify([id, backing]), async () => [await placeOf(file, backing)]);
  const { later, alike, next } = place!;
  if (alike < 0.25 || alike < 1.15 * next) throw new Error(`the video has no sure place under the backing, which may be another recording (at best ${later}s later, where the bass is ${alike.toFixed(2)} alike and ${next.toFixed(2)} at the next place): say how much later the backing runs than the video with 화면 <seconds>, or 화면 없음 for none`);
  return { file, later };
}
