import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { defaultPaths } from "../config/paths.ts";

/**
 * Reverse engineering with rev.ng (https://docs.rev.ng): its free decompiler pipeline, run as a CLI.
 * - rev.ng runs only on Linux x86-64: a `revng` on PATH is used as is, otherwise the revng/revng image under Docker
 *   (linux/amd64, so Apple Silicon emulates it), with only the project directory mounted.
 * - One project directory per name under <dataDir>/re/<project>: the input binary, revng.yml (the model, which the agent
 *   edits to rename functions, fix prototypes and leave comments) and the artifact cache (XDG_CACHE_HOME inside it).
 * - Static analysis only: rev.ng lifts the code, it does not run the binary.
 */
export const RE_ROOT = (): string => join(defaultPaths().dataDir, "re");
const PROJECT = /^[A-Za-z0-9_.-]{1,64}$/;
const IMAGE = "revng/revng";
const OUTPUT_CHARS = 20_000;
const TIMEOUT_MS = 15 * 60_000;

export function projectDir(project: string): string {
  if (!PROJECT.test(project) || project.startsWith(".")) throw new Error("project: letters, digits, _ . - only (it names a directory)");
  const dir = join(RE_ROOT(), project);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Puts the binary to analyse into the project: a local absolute path is copied, an http(s) URL is downloaded. Returns its file name inside the project. */
export async function importInput(dir: string, input: string): Promise<string> {
  if (/^https?:\/\//.test(input)) {
    const res = await fetch(input, { redirect: "follow" });
    if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
    const name = safeName(basename(new URL(input).pathname) || "input.bin");
    writeFileSync(join(dir, name), Buffer.from(await res.arrayBuffer()));
    return name;
  }
  const path = resolve(input);
  if (!existsSync(path)) throw new Error(`input not found: ${path}`);
  const name = safeName(basename(path));
  copyFileSync(path, join(dir, name));
  return name;
}

const safeName = (name: string): string => name.replace(/[^A-Za-z0-9_.-]/g, "_").replace(/^\.+/, "") || "input.bin";
const quote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

function exec(file: string, args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string; error?: string }> {
  return new Promise((done) => execFile(file, args, { cwd, timeout: TIMEOUT_MS, maxBuffer: 200_000_000 }, (error, stdout, stderr) => done({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout: String(stdout), stderr: String(stderr), ...(error && typeof error.code !== "number" ? { error: error.message } : {}) })));
}

let native: Promise<boolean> | undefined;
const hasNative = (): Promise<boolean> => (native ??= exec("sh", ["-c", "command -v revng"], process.cwd()).then((r) => r.code === 0 && r.stdout.trim() !== ""));

/**
 * Runs `revng <args>` in the project directory (paths in args are relative to it). plain pipes stdout through
 * `revng ptml`, which strips PTML markup into plain C/assembly text. Long output is saved under out/ in the project and
 * the head is returned with that path, for Read.
 */
export async function runRevng(input: { project: string; args: string[]; plain?: boolean; input?: string }): Promise<string> {
  const dir = projectDir(input.project);
  const notes: string[] = [`project dir: ${dir}`];
  if (input.input !== undefined) notes.push(`input copied as ${await importInput(dir, input.input)}`);
  if (input.args.length === 0) return `${notes.join("\n")}\nNo args: nothing run. Try [\"quick\",\"artifact\",\"--help\"] or [\"project\",\"init\",\"<binary>\"].`;
  const command = `${["revng", ...input.args].map(quote).join(" ")}${input.plain === true ? " | revng ptml" : ""}`;
  const local = await hasNative();
  const run = local
    ? await exec("sh", ["-c", `set -o pipefail 2>/dev/null; XDG_CACHE_HOME=${quote(join(dir, ".cache"))} ${command}`], dir)
    : await exec("docker", ["run", "--rm", "--platform", "linux/amd64", "-v", `${dir}:/work`, "-w", "/work", "-e", "XDG_CACHE_HOME=/work/.cache", IMAGE, "bash", "-c", `set -o pipefail; export PATH="$PATH:/revng"; ${command}`], dir);
  if (run.error !== undefined && /ENOENT/.test(run.error)) throw new Error("Neither revng nor docker is installed on this host. On macOS: brew install colima docker && colima start (Apple Silicon: colima start --arch x86_64 or with Rosetta), then retry; the first run pulls the revng/revng image.");
  if (!local && /Cannot connect to the Docker daemon|docker daemon is not running/i.test(run.stderr)) throw new Error("Docker is installed but its daemon is not running: start it (colima start) and retry.");
  notes.push(`ran via ${local ? "local revng" : `docker ${IMAGE}`}: exit ${run.code}${run.error === undefined ? "" : ` (${run.error})`}`);
  let out = run.stdout;
  if (out.length > OUTPUT_CHARS) {
    mkdirSync(join(dir, "out"), { recursive: true });
    const file = join(dir, "out", `${new Date().toISOString().replace(/[:.]/g, "-")}.txt`);
    writeFileSync(file, out);
    out = `${out.slice(0, OUTPUT_CHARS)}\n… (${run.stdout.length} chars; full output saved to ${file}, Read or Grep it)`;
  }
  const err = run.stderr.trim();
  return [...notes, out, err === "" ? "" : `stderr:\n${err.slice(-4000)}`].filter((s) => s !== "").join("\n");
}
