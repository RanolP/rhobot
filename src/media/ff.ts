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
