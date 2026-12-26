/**
 * Measures what a model only estimates: a picture or a video's frames with OpenCV (measure-image.py), a voice with Praat (measure-voice.py),
 * taken out of its song first by Meta's DeFormer when asked (measure-vocals.py).
 * Python and its packages come from uv at pinned versions. The caller picks one of a few measurements; no code from outside runs. The file
 * is untrusted: FFmpeg gets a named demuxer and no protocol but file, and Python runs isolated, without this process's environment.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cliBin, miseExec, userCliEnv } from "../config/paths.ts";
import { followPublic } from "../web/read.ts";
import { durationOf } from "./frames.ts";
import { ffBinary } from "./video.ts";

const PACKAGES = ["numpy==2.2.6", "opencv-python-headless==4.13.0.92", "praat-parselmouth==0.4.7"];
const VOCAL_PACKAGES = ["numpy==2.2.6", "mlx==0.33.0", "torch==2.11.0", "torchaudio==2.11.0", "soundfile==0.14.0", "deformer @ https://github.com/facebookresearch/DeFormer/archive/479901744958475bca09d0c1e52ae088752fb056.tar.gz"];
/** The longest stretch of a song one call separates: some 3.5 seconds of work for each second of it on an M5. */
const MAX_SONG_SECONDS = 60;
const MAX_BYTES = 200_000_000;
/** The longest stretch of sound one call measures, and the most frames one motion call compares. */
export const MAX_SECONDS = 180;
const MAX_FRAMES = 40;

export type Measured = { result: Record<string, unknown>; picture: { path: string; data: string; mimeType: string } };
type Mark = { px: number; value: number };
export type ImageMeasureArgs = {
  source: string; op: "colors" | "shapes" | "curve" | "diff" | "motion"; at?: number; to?: number; other?: string; other_at?: number;
  region?: { x: number; y: number; width: number; height: number }; points?: { x: number; y: number }[]; color?: string; tolerance?: number; min_area?: number; axes?: { x?: Mark[]; y?: Mark[] };
};
export type VoiceMeasureArgs = { source: string; song?: boolean; from?: number; to?: number; floor?: number; ceiling?: number };

/** What a file is by its first bytes: a picture, or the FFmpeg demuxer that opens it. Its name and content-type are only claims. */
export function formatOf(b: Uint8Array): "image" | "wav" | "ogg" | "flac" | "aac" | "mp3" | "mov" | "matroska" | undefined {
  const s = Buffer.from(b.subarray(0, 16)).toString("latin1");
  if (/^(\x89PNG|\xff\xd8\xff|GIF8|BM|II\*\0|MM\0\*|RIFF[\s\S]{4}WEBP)/.test(s)) return "image";
  if (/^RIFF[\s\S]{4}WAVE/.test(s)) return "wav";
  if (s.startsWith("OggS")) return "ogg";
  if (s.startsWith("fLaC")) return "flac";
  if (s.startsWith("\x1aE\xdf\xa3")) return "matroska";
  if (s.slice(4, 8) === "ftyp") return /^(avif|avis|heic|heix|mif1)/.test(s.slice(8)) ? undefined : "mov";
  if (/^\xff[\xf0\xf1\xf8\xf9]/.test(s)) return "aac";
  if (/^(ID3|\xff[\xe2-\xff])/.test(s)) return "mp3";
  return undefined;
}

async function load(source: string): Promise<{ bytes: Uint8Array; format: NonNullable<ReturnType<typeof formatOf>> }> {
  let bytes: Uint8Array;
  const tooLarge = (n: number) => { if (n > MAX_BYTES) throw new Error(`${source} is too large to measure (${Math.round(n / 1e6)} MB, at most ${MAX_BYTES / 1e6}).`); };
  if (/^https?:\/\//i.test(source)) {
    const { res } = await followPublic(source, { signal: AbortSignal.timeout(120_000), headers: { "user-agent": "Mozilla/5.0 rhobot" } });
    if (!res.ok) throw new Error(`fetch ${source}: HTTP ${res.status}`);
    tooLarge(Number(res.headers.get("content-length") ?? "0"));
    bytes = new Uint8Array(await res.arrayBuffer());
  } else {
    tooLarge((await stat(source)).size);
    bytes = await readFile(source);
  }
  tooLarge(bytes.byteLength);
  const format = formatOf(bytes);
  if (format === undefined) throw new Error("Not a picture, video or sound file this can open (png, jpeg, webp, gif, bmp, tiff; mp4, mov, webm; wav, mp3, m4a, aac, ogg, flac). A page's address is not its file: give the file's own url. A HEIC or AVIF picture goes through image_edit first.");
  return { bytes, format };
}

type Ran = { ok: boolean; out: string; err: string };
const exec = (cmd: string, args: string[], cwd: string, timeout: number, env?: NodeJS.ProcessEnv): Promise<Ran> =>
  new Promise((resolve) => execFile(cmd, args, { cwd, timeout, maxBuffer: 10_000_000, ...(env === undefined ? {} : { env }) }, (e, out, err) => resolve({ ok: e === null, out: String(out), err: String(err) || (e?.message ?? "") })));

/** Runs FFmpeg on the file named in. Its output's absence is the caller's to judge; the length is what it says of the input. */
async function ffmpeg(dir: string, format: string, before: string[], after: string[]): Promise<{ seconds: number | undefined; err: string }> {
  const bin = ffBinary("ffmpeg");
  if (bin === undefined) throw new Error("FFmpeg is not installed, so this file cannot be opened.");
  const { err } = await exec(bin, ["-hide_banner", "-nostdin", ...before, "-protocol_whitelist", "file", "-f", format, "-i", join(dir, "in"), ...after], dir, 120_000);
  return { seconds: durationOf(err), err };
}
const lastLine = (s: string) => s.trim().split("\n").at(-1) ?? "";

/** Runs a script on a job dir. uv answers from its cache; only when that lacks something does it go to the network. */
export async function uvRun(dir: string, script: string, packages: readonly string[], limitMs: number): Promise<Ran> {
  const bare = cliBin("uv");
  const uv = miseExec("uv") ?? (bare === undefined ? undefined : { cmd: bare, args: [] });
  if (uv === undefined) throw new Error("Neither mise nor uv was found, so the measuring scripts cannot run.");
  const env = Object.fromEntries(Object.entries(userCliEnv()).filter(([k]) => /^(PATH|HOME|USER|TMPDIR|LANG|SSL_CERT_FILE|(MISE|UV|XDG)_\w+|https?_proxy)$/i.test(k)));
  const run = (offline: boolean) => exec(uv.cmd, [...uv.args, "run", "--no-project", "--no-config", ...(offline ? ["--offline"] : []), "--python", "3.12", ...packages.flatMap((p) => ["--with", p]), "python", "-I", fileURLToPath(new URL(script, import.meta.url)), dir], dir, offline ? limitMs : limitMs + 180_000, env);
  const started = join(dir, "started");
  await rm(started, { force: true });
  let ran = await run(true);
  if (!existsSync(started)) ran = await run(false);
  if (!existsSync(started)) throw new Error(`uv could not prepare Python with ${packages.join(", ")}: ${ran.err.trim().slice(-600)}`);
  return ran;
}

/** A measuring script's result for a job dir, with the picture it drew. */
async function python(dir: string, script: string, args: object): Promise<Measured> {
  await writeFile(join(dir, "args.json"), JSON.stringify(args));
  const ran = await uvRun(dir, script, PACKAGES, 120_000);
  const result = await readFile(join(dir, "result.json"), "utf8").then((t) => JSON.parse(t) as Record<string, unknown>, () => undefined);
  if (result === undefined) throw new Error(`The measurement broke or ran out of time: ${ran.err.trim().slice(-600)}`);
  if (typeof result["error"] === "string") throw new Error(result["error"]);
  const data = await readFile(join(dir, "view.jpg"));
  const path = join(await mkdtemp(join(tmpdir(), "rhobot-measured-")), "measured.jpg");
  await writeFile(path, data);
  return { result, picture: { path, data: data.toString("base64"), mimeType: "image/jpeg" } };
}

async function inJob<T>(work: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "rhobot-measure-"));
  try {
    return await work(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const beyond = (at: number, seconds: number | undefined, err: string) => new Error(seconds !== undefined && at >= seconds ? `The file is ${seconds}s long; ${at}s is past its end.` : `FFmpeg could not read it: ${lastLine(err)}`);

/** Puts one picture into the job as <name>.*: the file itself, or a video's frame at a moment, in its own size. */
async function still(dir: string, name: string, source: string, at: number | undefined): Promise<number | undefined> {
  const { bytes, format } = await load(source);
  if (format === "image") {
    await writeFile(join(dir, `${name}.img`), bytes);
    return undefined;
  }
  await writeFile(join(dir, "in"), bytes);
  const moment = at ?? 0;
  const { seconds, err } = await ffmpeg(dir, format, ["-ss", String(moment)], ["-an", "-frames:v", "1", "-y", join(dir, `${name}.png`)]);
  if (!existsSync(join(dir, `${name}.png`))) throw beyond(moment, seconds, err);
  return moment;
}

export const imageMeasure = (a: ImageMeasureArgs): Promise<Measured> =>
  inJob(async (dir) => {
    const args = { ...a, tolerance: a.tolerance ?? 12 };
    if (a.op !== "motion") {
      const at = await still(dir, "a", a.source, a.at);
      if (a.op === "diff") {
        if (a.other === undefined && a.other_at === undefined) throw new Error("diff needs other (a second picture) or other_at (another moment of the same video).");
        await still(dir, "b", a.other ?? a.source, a.other_at);
      }
      const got = await python(dir, "measure-image.py", args);
      return at === undefined ? got : { ...got, result: { at, ...got.result } };
    }
    const { bytes, format } = await load(a.source);
    if (format === "image") throw new Error("motion needs a video; for two pictures use diff.");
    await writeFile(join(dir, "in"), bytes);
    const start = a.at ?? 0;
    const { seconds } = await ffmpeg(dir, format, [], []);
    if (seconds === undefined) throw new Error("The video's length could not be read.");
    const span = Math.min(a.to ?? seconds, seconds) - start;
    if (span <= 0) throw beyond(start, seconds, "to must be after at");
    const step = Math.max(span / MAX_FRAMES, 0.04);
    const { err } = await ffmpeg(dir, format, ["-ss", String(start)], ["-t", String(span), "-an", "-vf", `fps=${1 / step}`, "-frames:v", String(MAX_FRAMES), "-y", join(dir, "f%04d.png")]);
    if (!existsSync(join(dir, "f0001.png"))) throw beyond(start, seconds, err);
    return python(dir, "measure-image.py", { ...args, start, step });
  });

let separating: Promise<unknown> = Promise.resolve();
/** Leaves only the singing of the job's mix.wav in a.wav, one job at a time: each holds some 8 GB. The stereo vocal is kept for the caller. */
export async function vocalOf(dir: string): Promise<Record<string, unknown>> {
  const turn = separating.then(() => uvRun(dir, "measure-vocals.py", VOCAL_PACKAGES, 900_000));
  separating = turn.catch(() => undefined);
  const ran = await turn;
  const said = await readFile(join(dir, "vocals.json"), "utf8").then((t) => JSON.parse(t) as Record<string, unknown>, () => undefined);
  if (said === undefined) throw new Error(`Separating the vocal broke or ran out of time: ${ran.err.trim().slice(-600)}`);
  const path = join(await mkdtemp(join(tmpdir(), "rhobot-measured-")), "vocals.wav");
  await copyFile(join(dir, "vocals.wav"), path);
  return { path, ...said };
}

export const voiceMeasure =(a: VoiceMeasureArgs): Promise<Measured> =>
  inJob(async (dir) => {
    const { bytes, format } = await load(a.source);
    if (format === "image") throw new Error("That is a picture; it has no sound.");
    await writeFile(join(dir, "in"), bytes);
    const start = a.from ?? 0;
    if (a.to !== undefined && a.to <= start) throw new Error("to must be after from.");
    const most = a.song ? MAX_SONG_SECONDS : MAX_SECONDS;
    const span = Math.min(most, (a.to ?? Infinity) - start);
    const sound = join(dir, a.song ? "mix.wav" : "a.wav");
    const { seconds, err } = await ffmpeg(dir, format, ["-ss", String(start)], ["-t", String(span), "-vn", "-ac", a.song ? "2" : "1", "-ar", "44100", "-c:a", "pcm_s16le", "-y", sound]);
    if (seconds !== undefined && start >= seconds) throw beyond(start, seconds, err);
    if (!existsSync(sound)) throw new Error(/does not contain any stream|matches no streams/i.test(err) ? "The file has no sound track." : `FFmpeg could not read its sound: ${lastLine(err)}`);
    const vocal = a.song ? await vocalOf(dir) : undefined;
    const got = await python(dir, "measure-voice.py", { start, floor: a.floor, ceiling: a.ceiling });
    const end = Math.min(a.to ?? Infinity, seconds ?? Infinity);
    const result = { ...got.result, ...(vocal === undefined ? {} : { vocal }), ...(end - start > most + 0.5 ? { not_measured: `after ${start + most}s: one call takes ${most}s, go on with from` } : {}) };
    return { ...got, result };
  });
