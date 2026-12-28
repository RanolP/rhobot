/**
 * A long video cut for streaming (HLS): the same moments in several qualities, so a player on a slow line goes down to a
 * smaller one instead of stopping. Made once per file by FFmpeg and kept in the temporary folder; until it is there, and
 * for a small video, the file itself is played.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { durationOf } from "./frames.ts";
import { ffBinary } from "./video.ts";

/** A smaller file arrives soon enough whole. */
export const STREAM_FROM = 20 * 1024 * 1024;
export const MASTER = "master.m3u8";
/** The files of a stream, and nothing else of its folder. */
export const STREAM_FILE = /^(?:master|\d)\.m3u8$|^\d_init\.mp4$|^\d_\d+\.m4s$/;
/** The longer side of the picture, and the most kbit/s it gets. */
const QUALITIES = [[1920, 4500], [1280, 2000], [854, 900]] as const;

const making = new Map<string, Promise<string | undefined>>();
let last: Promise<unknown> = Promise.resolve();

/** Where the stream of a video, as it is now, is kept. */
export const streamHome = (path: string): string | undefined => {
  try {
    const { size, mtimeMs } = statSync(path);
    return join(tmpdir(), "rhobot-hls", createHash("sha1").update(`${path}\n${size}\n${mtimeMs}`).digest("hex").slice(0, 20));
  } catch {
    return undefined;
  }
};

/** The folder of a video's stream once it is made; asking for one that is not there yet starts making it. */
export function streamOf(path: string, from = STREAM_FROM): string | undefined {
  const dir = streamHome(path);
  if (dir === undefined) return undefined;
  if (existsSync(join(dir, MASTER))) return dir;
  void makeStream(path, from);
  return undefined;
}

/** Makes the stream of a video, one video at a time. Undefined for one that needs none or that FFmpeg cannot cut (not tried again by this process). */
export function makeStream(path: string, from = STREAM_FROM): Promise<string | undefined> {
  const dir = streamHome(path);
  if (dir === undefined || statSync(path).size < from) return Promise.resolve(undefined);
  if (existsSync(join(dir, MASTER))) return Promise.resolve(dir);
  let made = making.get(dir);
  if (made === undefined) {
    made = last.then(() => cut(path, dir)).catch((e: unknown) => {
      console.error(`hls: ${e instanceof Error ? e.message : String(e)}`);
      return undefined;
    });
    last = made;
    making.set(dir, made);
    // Made: from here on the folder answers, also after the system has cleared it.
    void made.then((d) => { if (d !== undefined) making.delete(dir); });
  }
  return made;
}

async function cut(path: string, dir: string): Promise<string> {
  const ffmpeg = ffBinary("ffmpeg");
  if (ffmpeg === undefined) throw new Error("FFmpeg is not installed");
  const input = ["-protocol_whitelist", "file", "-f", /\.webm$/i.test(path) ? "matroska" : "mov", "-i", path];
  const run = (args: string[]) => new Promise<{ ok: boolean; err: string }>((resolve) => execFile(ffmpeg, ["-hide_banner", "-nostdin", "-nostats", ...args], { timeout: 30 * 60_000, maxBuffer: 10_000_000 }, (e, _out, err) => resolve({ ok: e === null, err: String(err) })));
  // With no output FFmpeg exits 1, but only after it has described the input.
  const { err: about } = await run(input);
  const seconds = durationOf(about);
  const size = /Video: .*?\b(\d{2,5})x(\d{2,5})\b/.exec(about);
  if (seconds === undefined || seconds <= 0 || size === null) throw new Error("the video could not be read");
  const long = Math.max(Number(size[1]), Number(size[2]));
  const own = (statSync(path).size * 8) / 1000 / seconds;
  const smaller = QUALITIES.filter(([side]) => side < long);
  const top = Math.min(long, QUALITIES[0][0]);
  const kinds = [[top, Math.max(400, Math.min(own, QUALITIES.find(([side]) => side <= top)?.[1] ?? 900))] as const, ...smaller.filter(([side]) => side < top)];
  const sound = /Audio: /.test(about);
  const parent = join(tmpdir(), "rhobot-hls");
  await mkdir(parent, { recursive: true });
  const errors: string[] = [];
  // The Mac's own encoder is many times faster; where it is missing, x264.
  for (const encoder of [["h264_videotoolbox", "-allow_sw", "1"], ["libx264", "-preset", "veryfast"]]) {
    const work = await mkdtemp(join(parent, "part-"));
    const graph = `[0:v:0]split=${kinds.length}${kinds.map((_, i) => `[s${i}]`).join("")};${kinds.map(([side], i) => `[s${i}]scale=${side}:${side}:force_original_aspect_ratio=decrease:force_divisible_by=2,format=yuv420p[v${i}]`).join(";")}`;
    const { ok, err } = await run([
      "-loglevel", "error", ...input, "-filter_complex", graph,
      ...kinds.flatMap((_, i) => ["-map", `[v${i}]`, ...(sound ? ["-map", "0:a:0"] : [])]),
      "-c:v", ...encoder, "-profile:v", "high",
      ...kinds.flatMap(([, rate], i) => [`-b:v:${i}`, `${Math.round(rate)}k`, `-maxrate:v:${i}`, `${Math.round(rate * 1.3)}k`, `-bufsize:v:${i}`, `${Math.round(rate * 2)}k`]),
      // Every quality begins a piece at the same moment, so a player changes between them without a seam.
      "-force_key_frames", "expr:gte(t,n_forced*4)",
      ...(sound ? ["-c:a", "aac", "-b:a", "192k", "-ac", "2"] : []),
      "-f", "hls", "-hls_time", "4", "-hls_playlist_type", "vod", "-hls_flags", "independent_segments", "-hls_segment_type", "fmp4",
      "-hls_fmp4_init_filename", "%v_init.mp4", "-hls_segment_filename", join(work, "%v_%d.m4s"), "-master_pl_name", MASTER,
      "-var_stream_map", kinds.map((_, i) => (sound ? `v:${i},a:${i}` : `v:${i}`)).join(" "), join(work, "%v.m3u8"),
    ]);
    if (ok && existsSync(join(work, MASTER))) {
      // Another process may have been first.
      await rename(work, dir).catch(async (e: unknown) => {
        await rm(work, { recursive: true, force: true });
        if (!existsSync(join(dir, MASTER))) throw e;
      });
      return dir;
    }
    await rm(work, { recursive: true, force: true });
    errors.push(`${encoder[0]}: ${err.trim().split("\n").at(-1) ?? ""}`);
  }
  throw new Error(errors.join("; "));
}
