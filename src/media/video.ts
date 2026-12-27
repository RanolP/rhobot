/** Render an HTML composition to video with the HyperFrames CLI (headless Chrome + FFmpeg, run through npx).
 *  The composition is written to a fresh temp project (or an existing project dir is used); `check` runs first and its
 *  failures come back instead of a render, so the caller fixes the HTML and calls again. Telemetry is turned off. */
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { userCliEnv } from "../config/paths.ts";

export interface VideoRenderArgs {
  html?: string;
  files?: Record<string, string>;
  project?: string;
  at?: number[];
  render?: boolean;
  quality?: "draft" | "looks" | "delivery";
  format?: "mp4" | "gif";
}

/** Pure check of a project-relative file path; returns an error message or undefined. */
export function projectPathProblem(rel: string): string | undefined {
  if (rel === "" || isAbsolute(rel)) return `file path must be relative to the project: ${rel}`;
  const n = normalize(rel);
  if (n.startsWith("..") || n.split(/[\\/]/).includes("..")) return `file path leaves the project: ${rel}`;
  return undefined;
}

/** This check's snapshot PNGs, absolute, from its report: each run saves them in a folder of its own, beside those of earlier runs. */
export function snapshotPaths(dir: string, snapshots: unknown): string[] {
  const files = (snapshots as { files?: unknown } | undefined)?.files;
  return Array.isArray(files) ? files.filter((f): f is string => typeof f === "string").map((f) => (isAbsolute(f) ? f : join(dir, f))) : [];
}

const npx = (): string => {
  const beside = join(dirname(process.execPath), "npx");
  return existsSync(beside) ? beside : "npx";
};

/** The ffmpeg/ffprobe to hand HyperFrames, named outright: a PATH lookup can land on a version-manager shim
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

/** Telemetry off, non-interactive, FFmpeg named by path. */
const cliEnv = (): NodeJS.ProcessEnv => {
  const env = userCliEnv();
  const ffmpeg = ffBinary("ffmpeg");
  const ffprobe = ffBinary("ffprobe");
  return {
    ...env,
    PATH: `/opt/homebrew/bin:/usr/local/bin:${env["PATH"] ?? ""}`,
    ...(ffmpeg ? { HYPERFRAMES_FFMPEG_PATH: ffmpeg } : {}),
    ...(ffprobe ? { HYPERFRAMES_FFPROBE_PATH: ffprobe } : {}),
    HYPERFRAMES_NO_TELEMETRY: "1",
    DO_NOT_TRACK: "1",
    CI: "1",
  };
};

/** An exact version: npx with a floating spec (@latest) installs whatever was just published on every render, so a hijacked release would run at once. Bump it on purpose. */
export const HYPERFRAMES_SPEC = "hyperframes@0.10.46";

const run =(args: string[], cwd: string, timeout: number): Promise<{ code: number; out: string; err: string }> =>
  new Promise((resolve) =>
    execFile(npx(), ["--yes", HYPERFRAMES_SPEC, ...args], { cwd, timeout, maxBuffer: 20_000_000, env: cliEnv() }, (e, out, err) =>
      resolve({ code: e ? (typeof e.code === "number" ? e.code : 1) : 0, out: String(out), err: String(err) }),
    ),
  );

const tail = (s: string, n = 3000) => (s.length > n ? `…${s.slice(-n)}` : s);

export async function videoRender(a: VideoRenderArgs): Promise<string> {
  let dir: string;
  if (a.project) {
    if (!isAbsolute(a.project) || !existsSync(join(a.project, "index.html"))) throw new Error(`project must be an absolute dir holding index.html: ${a.project}`);
    dir = a.project;
  } else {
    if (!a.html) throw new Error("give html (the index.html composition) or project");
    dir = await mkdtemp(join(tmpdir(), "rhobot-video-"));
    await writeFile(join(dir, "index.html"), a.html);
    for (const [rel, content] of Object.entries(a.files ?? {})) {
      const problem = projectPathProblem(rel);
      if (problem) throw new Error(problem);
      await mkdir(dirname(join(dir, rel)), { recursive: true });
      await writeFile(join(dir, rel), content);
    }
  }
  // --at only picks the audited times; --snapshots is what saves those frames as PNGs.
  const checkArgs = ["check", dir, "--json", ...(a.at?.length ? ["--at", a.at.join(","), "--snapshots"] : [])];
  const check = await run(checkArgs, dir, 300_000);
  let report: { ok?: boolean; snapshots?: unknown } | undefined;
  try {
    report = JSON.parse(check.out) as { ok?: boolean; snapshots?: unknown };
  } catch {
    report = undefined;
  }
  if (!report) return JSON.stringify({ ok: false, stage: "check", dir, error: tail(`${check.out}\n${check.err}`), hint: "The CLI did not run: Node >= 22.19 and FFmpeg are needed; run again after fixing the setup it names." });
  const snapshots = snapshotPaths(dir, report.snapshots);
  if (report.ok === false) return JSON.stringify({ ok: false, stage: "check", dir, report: tail(check.out, 6000), snapshots, hint: "Fix every error (each has a Fix: line) and call again." });
  if (a.render === false) return JSON.stringify({ ok: true, stage: "check", dir, snapshots, warnings: tail(check.out, 3000), hint: "Read the snapshot PNGs to look at the frames; call again with render to make the file." });
  const ext = a.format === "gif" ? "gif" : "mp4";
  const out = join(dir, `out.${ext}`);
  const render = await run(["render", dir, "-o", out, "--quality", a.quality ?? "looks", "--format", ext], dir, 900_000);
  if (render.code !== 0 || !existsSync(out)) return JSON.stringify({ ok: false, stage: "render", dir, error: tail(`${render.out}\n${render.err}`) });
  return JSON.stringify({ ok: true, path: out, dir, snapshots, hint: "send_file the path to deliver it." });
}
