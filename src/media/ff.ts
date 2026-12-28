import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/** The ffmpeg/ffprobe to run, named outright: a PATH lookup can land on a version-manager shim
 *  (mise, asdf) that has no version set and exits 1. A system install wins; else the bundled installer package. */
export function ffBinary(name: "ffmpeg" | "ffprobe", exists: (p: string) => boolean = existsSync, bundled: () => string | undefined = () => bundledFf(name)): string | undefined {
  for (const dir of ["/opt/homebrew/bin", "/usr/local/bin"]) if (exists(`${dir}/${name}`)) return `${dir}/${name}`;
  return bundled();
}

const bundledFf = (name: "ffmpeg" | "ffprobe"): string | undefined => {
  try {
    const req = createRequire(import.meta.url);
    const installer = req.resolve(`@${name}-installer/${name}/package.json`);
    const manifest = createRequire(installer).resolve(`@${name}-installer/${process.platform}-${process.arch}/package.json`);
    const bin = join(dirname(manifest), name);
    return existsSync(bin) ? bin : undefined;
  } catch {
    return undefined;
  }
};

/** What an FFmpeg run ends with: its output, or its complaint. */
export const ended = (p: ChildProcess): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const [out, err]: Buffer[][] = [[], []];
    p.stdout?.on("data", (d: Buffer) => out!.push(d));
    p.stderr?.on("data", (d: Buffer) => err!.push(d));
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve(Buffer.concat(out!)) : reject(new Error(`FFmpeg: ${Buffer.concat(err!).toString().trim().slice(-600)}`))));
  });
