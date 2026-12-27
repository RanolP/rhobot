// What checks of a made video share: its frames and its sound, each decoded once however many moments are looked at (an FFmpeg
// start and seek per moment, or a Python per picture, cost more than making the video).
import { execFile } from "node:child_process";
import { ffBinary } from "../src/media/video.ts";

/** The checks film at 10 frames a second: a third of a real film's work. */
const [WIDTH, HEIGHT, FPS] = [1920, 1080, 10];
const run = (args: string[]): Promise<Buffer> =>
  new Promise((resolve, reject) => execFile(ffBinary("ffmpeg")!, ["-loglevel", "error", ...args, "-f", "rawvideo", "-"], { encoding: "buffer", maxBuffer: 2 ** 31 }, (e, out) => (e ? reject(e) : resolve(out))));

export type Box = { x: number; y: number; width: number; height: number };
export type Frame = {
  /** How many of a box's points have this colour (#rrggbb), each part of it within 40. */
  count(color: string, box: Box): number;
  /** The mean green of a box. */
  green(box: Box): number;
  /** How far apart two frames are, a mean over every third point of every third row. */
  apart(other: Frame): number;
  rgb: Buffer;
};

/** The frames of a 1920x1080 video at 10 fps that are shown first from these seconds on. */
export async function framesAt(video: string, seconds: readonly number[]): Promise<Map<number, Frame>> {
  const numbers = seconds.map((s) => Math.ceil(s * FPS - 1e-4));
  const wanted = [...new Set(numbers)].sort((a, b) => a - b);
  const raw = await run(["-i", video, "-an", "-vf", `select='${wanted.map((n) => `eq(n,${n})`).join("+")}'`, "-vsync", "0", "-frames:v", String(wanted.length), "-pix_fmt", "rgb24"]);
  const size = WIDTH * HEIGHT * 3;
  if (raw.length !== size * wanted.length) throw new Error(`${raw.length / size} frames of ${wanted.length} in ${video}`);
  const frames = new Map(wanted.map((n, k) => [n, frameOf(raw.subarray(k * size, (k + 1) * size))]));
  return new Map(seconds.map((s, k) => [s, frames.get(numbers[k]!)!]));
}

function frameOf(rgb: Buffer): Frame {
  const each = (box: Box, see: (at: number) => void) => {
    for (let y = box.y; y < box.y + box.height; y++) for (let x = box.x; x < box.x + box.width; x++) see((y * WIDTH + x) * 3);
  };
  return {
    rgb,
    count(color, box) {
      const tint = [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16)) as [number, number, number];
      let n = 0;
      each(box, (at) => { if (Math.abs(rgb[at]! - tint[0]) < 40 && Math.abs(rgb[at + 1]! - tint[1]) < 40 && Math.abs(rgb[at + 2]! - tint[2]) < 40) n++; });
      return n;
    },
    green(box) {
      let sum = 0;
      each(box, (at) => { sum += rgb[at + 1]!; });
      return sum / (box.width * box.height);
    },
    apart(other) {
      let [sum, n] = [0, 0];
      for (let y = 0; y < HEIGHT; y += 3) for (let x = 0; x < WIDTH; x += 3, n++) sum += Math.abs(rgb[(y * WIDTH + x) * 3 + 1]! - other.rgb[(y * WIDTH + x) * 3 + 1]!);
      return sum / n;
    },
  };
}

/** A file's sound through an FFmpeg filter: the mean and the highest level, in dB, of a stretch of it. */
export async function soundOf(file: string, filter = "anull"): Promise<{ mean(at: number, seconds: number): number; most(at: number, seconds: number): number }> {
  const raw = await new Promise<Buffer>((resolve, reject) => execFile(ffBinary("ffmpeg")!, ["-loglevel", "error", "-i", file, "-vn", "-af", filter, "-ar", "48000", "-ac", "2", "-f", "f32le", "-"], { encoding: "buffer", maxBuffer: 2 ** 30 }, (e, out) => (e ? reject(e) : resolve(out))));
  const samples = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length));
  const part = (at: number, seconds: number) => samples.subarray(Math.round(at * 48_000) * 2, Math.round((at + seconds) * 48_000) * 2);
  return {
    mean: (at, seconds) => { const p = part(at, seconds); return 10 * Math.log10(p.reduce((n, v) => n + v * v, 0) / p.length); },
    most: (at, seconds) => 20 * Math.log10(part(at, seconds).reduce((n, v) => Math.max(n, Math.abs(v)), 0)),
  };
}
