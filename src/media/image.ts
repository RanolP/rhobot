/** Crop / resize / convert an image with macOS sips (built in, no install). Output goes to a fresh temp file for send_file; agents cannot Read it there, so a preview comes back with it. */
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

async function imageSize(path: string): Promise<{ width: number; height: number }> {
  // A PNG says it in its first chunk; asking sips takes as long as an edit does.
  const bytes = await readFile(path);
  if (bytes.subarray(0, 8).equals(PNG) && bytes.toString("latin1", 12, 16) === "IHDR" && bytes.length >= 24) return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  const out = await sips(["-g", "pixelWidth", "-g", "pixelHeight", path]);
  const num = (k: string) => Number(new RegExp(`${k}:\\s*(\\d+)`).exec(out)?.[1]);
  return { width: num("pixelWidth"), height: num("pixelHeight") };
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Pure check of a crop box against the source size; returns an error message or undefined. */
export function cropProblem(size: { width: number; height: number }, c: { x: number; y: number; width: number; height: number }): string | undefined {
  if ([c.x, c.y, c.width, c.height].some((v) => !Number.isInteger(v) || v < 0) || c.width === 0 || c.height === 0) return "crop values must be non-negative integers with width/height > 0";
  if (c.x + c.width > size.width || c.y + c.height > size.height) return `crop box ${c.x},${c.y} ${c.width}x${c.height} falls outside the ${size.width}x${size.height} image`;
  return undefined;
}

/** Longest side of the preview the model sees, in pixels. */
const PREVIEW_MAX = 768;

export interface ImageEditResult {
  path: string;
  source: { width: number; height: number };
  result: { width: number; height: number };
  preview: { data: string; mimeType: string };
}

export async function imageEdit(a: ImageEditArgs): Promise<ImageEditResult> {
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
  }
  const box = (top: number, left: number) => ["--cropOffset", String(top), String(left), "-c", String(a.crop!.height), String(a.crop!.width)];
  if (a.crop && a.crop.x === 0 && a.crop.y === 0) {
    // sips takes the offset 0 0 as "not given" and cuts the centre, so the corner is cut from the image turned upside down. PNG in between loses nothing.
    const turned = join(dir, "turned.png");
    await sips(["-s", "format", "png", "-r", "180", input, "--out", turned]);
    if (a.crop.width < before.width || a.crop.height < before.height) await sips([...box(before.height - a.crop.height, before.width - a.crop.width), turned]);
    await sips([...args, "-r", "180", turned, "--out", out]);
  } else await sips([...args, ...(a.crop ? box(a.crop.y, a.crop.x) : []), input, "--out", out]);
  if (a.resize) await sips(["-z", String(a.resize.height), String(a.resize.width), out]);
  const after = await imageSize(out);
  // sips -Z also enlarges, so only a larger result is scaled down. The format stays, so transparency looks as it is.
  let shown = out;
  if (Math.max(after.width, after.height) > PREVIEW_MAX) {
    shown = join(dir, `preview${extname(out)}`);
    await sips(["-Z", String(PREVIEW_MAX), out, "--out", shown]);
  }
  return { path: out, source: before, result: after, preview: { data: (await readFile(shown)).toString("base64"), mimeType: `image/${format}` } };
}
