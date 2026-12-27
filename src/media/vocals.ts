/** The singing voice of a song, taken out of its mix by Meta's DeFormer (measure-vocals.py). */
import { copyFile, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { uvRun } from "./uv.ts";

const VOCAL_PACKAGES = ["numpy==2.2.6", "mlx==0.33.0", "torch==2.11.0", "torchaudio==2.11.0", "soundfile==0.14.0", "deformer @ https://github.com/facebookresearch/DeFormer/archive/479901744958475bca09d0c1e52ae088752fb056.tar.gz"];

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
