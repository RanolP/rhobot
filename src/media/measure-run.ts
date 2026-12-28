/**
 * Runs the two measuring scripts on a job folder: a picture or a video's frames with OpenCV (measure-image.py), a voice with Praat
 * (measure-voice.py). What the files in it come from, and that they are what they claim, is measure.ts.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { uvRun } from "./uv.ts";

const PACKAGES = ["numpy==2.2.6", "opencv-python-headless==4.13.0.92", "praat-parselmouth==0.4.7"];

export type Measured = { result: Record<string, unknown>; picture: { path: string; data: string; mimeType: string } };
type Mark = { px: number; value: number };
export type ImageAsked = {
  op: "colors" | "shapes" | "curve" | "diff" | "motion";
  region?: { x: number; y: number; width: number; height: number }; points?: { x: number; y: number }[]; color?: string; tolerance?: number; min_area?: number; axes?: { x?: Mark[]; y?: Mark[] };
};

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

export async function inJob<T>(work: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "rhobot-measure-"));
  try {
    return await work(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The job holds a.* (and b.* for diff), or for motion f0001.png and on, the first at start and each step seconds after the last. */
export const measureImage = (dir: string, asked: ImageAsked & { start?: number; step?: number }): Promise<Measured> => python(dir, "measure-image.py", { ...asked, tolerance: asked.tolerance ?? 12 });

/** The job holds a.wav, one channel; start: which second of the whole its first is. */
export const measureVoice = (dir: string, asked: { start: number; floor?: number; ceiling?: number }): Promise<Measured> => python(dir, "measure-voice.py", asked);
