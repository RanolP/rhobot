/** Crop / resize / convert an image with macOS sips (built in, no install). Output goes to a fresh temp file the caller can Read (to look) or send_file (to deliver). */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";

export interface ImageEditArgs {
  source: string;
  crop?: { x: number; y: number; width: number; height: number };
  resize?: { width: number; height: number };
  format?: "png" | "jpeg";
}

const sips = (args: string[]): Promise<string> =>
  new Promise((resolve, reject) => execFile("sips", args, { timeout: 30_000 }, (e, out, err) => (e ? reject(new Error(`sips failed: ${err || e.message}`)) : resolve(out))));

export async function imageSize(path: string): Promise<{ width: number; height: number }> {
  const out = await sips(["-g", "pixelWidth", "-g", "pixelHeight", path]);
  const num = (k: string) => Number(new RegExp(`${k}:\\s*(\\d+)`).exec(out)?.[1]);
  return { width: num("pixelWidth"), height: num("pixelHeight") };
}

/** Pure check of a crop box against the source size; returns an error message or undefined. */
export function cropProblem(size: { width: number; height: number }, c: { x: number; y: number; width: number; height: number }): string | undefined {
  if ([c.x, c.y, c.width, c.height].some((v) => !Number.isInteger(v) || v < 0) || c.width === 0 || c.height === 0) return "crop values must be non-negative integers with width/height > 0";
  if (c.x + c.width > size.width || c.y + c.height > size.height) return `crop box ${c.x},${c.y} ${c.width}x${c.height} falls outside the ${size.width}x${size.height} image`;
  return undefined;
}

export async function imageEdit(a: ImageEditArgs): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "rhobot-image-"));
  let input: string;
  if (/^https?:\/\//.test(a.source)) {
    const res = await fetch(a.source, { headers: { "user-agent": "Mozilla/5.0 rhobot" } });
    if (!res.ok) throw new Error(`fetch ${a.source}: HTTP ${res.status}`);
    const ext = extname(new URL(a.source).pathname).toLowerCase() || ".img";
    input = join(dir, `in${ext}`);
    await writeFile(input, new Uint8Array(await res.arrayBuffer()));
  } else {
    input = join(dir, `in${extname(a.source).toLowerCase()}`);
    await writeFile(input, await readFile(a.source));
  }
  const before = await imageSize(input);
  const format = a.format ?? "png";
  const out = join(dir, `out.${format === "jpeg" ? "jpg" : "png"}`);
  const args: string[] = ["-s", "format", format];
  if (a.crop) {
    const problem = cropProblem(before, a.crop);
    if (problem) throw new Error(problem);
    args.push("--cropOffset", String(a.crop.y), String(a.crop.x), "-c", String(a.crop.height), String(a.crop.width));
  }
  await sips([...args, input, "--out", out]);
  if (a.resize) await sips(["-z", String(a.resize.height), String(a.resize.width), out]);
  const after = await imageSize(out);
  return JSON.stringify({ path: out, source: before, result: after, hint: "Read the path to look at it; send_file it to deliver." });
}
