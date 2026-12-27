/** What a video file shows, as a picture: nine moments spread over it on one sheet, or one moment in full size. FFmpeg does it; the sound is not read. */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ffBinary } from "./video.ts";

const GRID = 3;
const FRAMES = GRID * GRID;

/** The length FFmpeg prints for an input, in seconds. */
export function durationOf(stderr: string): number | undefined {
  const m = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
  return m === null ? undefined : Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

/** A small JPEG of how a local video begins, to stand for it on a page. Undefined when FFmpeg cannot make one. */
export async function firstLook(path: string): Promise<Buffer | undefined> {
  const ffmpeg = ffBinary("ffmpeg");
  if (ffmpeg === undefined) return undefined;
  const input = ["-protocol_whitelist", "file", "-f", /\.webm$/i.test(path) ? "matroska" : "mov", "-i", path];
  // Half a second in, past a black first frame; a shorter video has only its first.
  for (const at of ["0.5", "0"]) {
    const args = ["-loglevel", "error", "-nostdin", "-ss", at, ...input, "-an", "-frames:v", "1", "-vf", "scale=704:704:force_original_aspect_ratio=decrease", "-q:v", "4", "-c:v", "mjpeg", "-f", "image2pipe", "pipe:1"];
    const made = await new Promise<Buffer>((resolve) => execFile(ffmpeg, args, { timeout: 20_000, maxBuffer: 10_000_000, encoding: "buffer" }, (e, out) => resolve(e === null ? out : Buffer.alloc(0))));
    if (made.length > 0) return made;
  }
  return undefined;
}

export async function videoFrames(bytes: Uint8Array, mimeType: string, at?: number): Promise<{ data: string; mimeType: string; note: string }> {
  const ffmpeg = ffBinary("ffmpeg");
  if (ffmpeg === undefined) throw new Error("FFmpeg is not installed, so the video cannot be shown.");
  const dir = await mkdtemp(join(tmpdir(), "frames-"));
  // The demuxer is named and only files may be opened: a downloaded file cannot pass as a playlist that reaches for others.
  const input = ["-protocol_whitelist", "file", "-f", /webm/i.test(mimeType) ? "matroska" : "mov", "-i", join(dir, "in")];
  const run = (args: string[]) => new Promise<{ ok: boolean; err: string }>((resolve) => execFile(ffmpeg, ["-hide_banner", "-nostdin", ...args], { timeout: 60_000, maxBuffer: 10_000_000 }, (e, _out, err) => resolve({ ok: e === null, err: String(err) })));
  try {
    await writeFile(join(dir, "in"), bytes);
    // With no output FFmpeg exits 1, but only after it has described the input.
    const seconds = durationOf((await run(input)).err);
    if (seconds === undefined || seconds <= 0) throw new Error("The video's length could not be read; the file may be broken.");
    if (at !== undefined && at >= seconds) throw new Error(`The video is ${seconds}s long; at must be below that.`);
    const out = join(dir, "out.jpg");
    const args = at === undefined
      ? [...input, "-vf", `fps=${FRAMES}/${seconds},scale=640:640:force_original_aspect_ratio=decrease,tile=${GRID}x${GRID}:padding=6`]
      : ["-ss", String(at), ...input, "-vf", "scale=1600:1600:force_original_aspect_ratio=decrease"];
    const made = await run([...args, "-an", "-frames:v", "1", "-q:v", "3", "-y", out]);
    const data = await readFile(out).catch(() => { throw new Error(`FFmpeg made no picture of the video: ${made.err.trim().split("\n").at(-1) ?? ""}`); });
    const step = seconds / FRAMES;
    const note = at === undefined
      ? `[video, ${seconds}s: ${FRAMES} moments about ${step.toFixed(1)}s apart, left to right, top to bottom. at (seconds) shows one in full size. The sound was not heard.]`
      : `[video, ${seconds}s: the moment at ${at}s. The sound was not heard.]`;
    return { data: data.toString("base64"), mimeType: "image/jpeg", note };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
