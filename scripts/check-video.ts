// What checks of a made video share: its frames and its sound, each decoded once however many moments are looked at (an FFmpeg
// start and seek per moment, or a Python per picture, cost more than making the video).
import { execFile } from "node:child_process";
import { ffBinary } from "../src/media/ff.ts";

/** The checks film at 10 frames a second and a quarter of the size: a fiftieth of a real film's work. karaoke-film.ts is a moment of a real one. */
export const ROUGH = { fps: 10, shrink: 4 };
const [WIDTH, HEIGHT] = [1920, 1080];
const run = (args: string[]): Promise<Buffer> =>
  new Promise((resolve, reject) => execFile(ffBinary("ffmpeg")!, ["-loglevel", "error", ...args, "-f", "rawvideo", "-"], { encoding: "buffer", maxBuffer: 2 ** 31 }, (e, out) => (e ? reject(e) : resolve(out))));

/** In points of the full 1920x1080 picture, whatever size was filmed. */
export type Box = { x: number; y: number; width: number; height: number };
export type Frame = {
  /** How many of a box's points, counted in those of the full picture, have this colour (#rrggbb), each part of it within 40. */
  count(color: string, box: Box): number;
  /** The mean green of a box. */
  green(box: Box): number;
  /** How far apart two frames are, a mean over every third point of every third row. */
  apart(other: Frame): number;
  rgb: Buffer;
};

/** The frames of a video filmed so that are shown first from these seconds on. */
export async function framesAt(video: string, seconds: readonly number[], { fps, shrink } = ROUGH): Promise<Map<number, Frame>> {
  const numbers = seconds.map((s) => Math.ceil(s * fps - 1e-4));
  const wanted = [...new Set(numbers)].sort((a, b) => a - b);
  const raw = await run(["-i", video, "-an", "-vf", `select='${wanted.map((n) => `eq(n,${n})`).join("+")}'`, "-vsync", "0", "-frames:v", String(wanted.length), "-pix_fmt", "rgb24"]);
  const size = (WIDTH * HEIGHT * 3) / shrink ** 2;
  if (raw.length !== size * wanted.length) throw new Error(`${raw.length / size} frames of ${wanted.length} in ${video}`);
  const frames = new Map(wanted.map((n, k) => [n, frameOf(raw.subarray(k * size, (k + 1) * size), shrink)]));
  return new Map(seconds.map((s, k) => [s, frames.get(numbers[k]!)!]));
}

/** A frame as karaoke-frame.ts makes it (planes of YUV 4:2:0 and how opaque each point is), over black. */
export function onBlack(yuva: Buffer, { shrink } = ROUGH): Frame {
  const [width, height] = [WIDTH / shrink, HEIGHT / shrink];
  const size = width * height;
  const rgb = new Uint8ClampedArray(size * 3);
  for (let i = 0; i < size; i++) {
    const there = yuva[size * 1.5 + i]! / 255;
    if (there === 0) continue;
    const c = size + Math.floor(Math.floor(i / width) / 2) * (width / 2) + ((i % width) >> 1);
    const [y, u, v] = [(yuva[i]! - 16) * 1.164, yuva[c]! - 128, yuva[c + size / 4]! - 128];
    rgb[i * 3] = (y + 1.793 * v) * there;
    rgb[i * 3 + 1] = (y - 0.213 * u - 0.533 * v) * there;
    rgb[i * 3 + 2] = (y + 2.112 * u) * there;
  }
  return frameOf(Buffer.from(rgb.buffer), shrink);
}

function frameOf(rgb: Buffer, shrink: number): Frame {
  const width = WIDTH / shrink;
  /** Sees every point of a box; how many there are. */
  const each = (box: Box, see: (at: number) => void): number => {
    const [left, right, top, bottom] = [box.x, box.x + box.width, box.y, box.y + box.height].map((v) => Math.round(v / shrink)) as [number, number, number, number];
    for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) see((y * width + x) * 3);
    return (right - left) * (bottom - top);
  };
  return {
    rgb,
    count(color, box) {
      const tint = [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16)) as [number, number, number];
      let n = 0;
      each(box, (at) => { if (Math.abs(rgb[at]! - tint[0]) < 40 && Math.abs(rgb[at + 1]! - tint[1]) < 40 && Math.abs(rgb[at + 2]! - tint[2]) < 40) n++; });
      return n * shrink ** 2;
    },
    green(box) {
      let sum = 0;
      const n = each(box, (at) => { sum += rgb[at + 1]!; });
      return sum / n;
    },
    apart(other) {
      let [sum, n] = [0, 0];
      for (let y = 0; y < HEIGHT / shrink; y += 3) for (let x = 0; x < width; x += 3, n++) sum += Math.abs(rgb[(y * width + x) * 3 + 1]! - other.rgb[(y * width + x) * 3 + 1]!);
      return sum / n;
    },
  };
}

/** Samples a second: the tones listened for are under 1 kHz. */
const HZ = 8000;
/** A file's sound through an FFmpeg filter: the mean and the highest level, in dB, of a stretch of it. */
export async function soundOf(file: string, filter = "anull"): Promise<{ mean(at: number, seconds: number): number; most(at: number, seconds: number): number }> {
  const raw = await new Promise<Buffer>((resolve, reject) => execFile(ffBinary("ffmpeg")!, ["-loglevel", "error", "-i", file, "-vn", "-af", filter, "-ar", String(HZ), "-ac", "1", "-f", "f32le", "-"], { encoding: "buffer", maxBuffer: 2 ** 30 }, (e, out) => (e ? reject(e) : resolve(out))));
  const samples = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length));
  const part = (at: number, seconds: number) => samples.subarray(Math.round(at * HZ), Math.round((at + seconds) * HZ));
  return {
    mean: (at, seconds) => { const p = part(at, seconds); return 10 * Math.log10(p.reduce((n, v) => n + v * v, 0) / p.length); },
    most: (at, seconds) => 20 * Math.log10(part(at, seconds).reduce((n, v) => Math.max(n, Math.abs(v)), 0)),
  };
}
