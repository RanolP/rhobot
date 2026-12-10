import { execFile } from "node:child_process";
import { lookup } from "node:dns/promises";
import { closeSync, existsSync, mkdirSync, openSync, readSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { basename, join, resolve, sep } from "node:path";
import { defaultPaths } from "../config/paths.ts";

/**
 * Reverse engineering with rev.ng (https://docs.rev.ng): its free decompiler pipeline, run as a CLI.
 * - Always inside Docker (the vendor's revng/revng image, linux/amd64; rev.ng runs only on Linux x86-64, Apple Silicon
 *   emulates it). Only the project directory is mounted, so revng's args cannot reach any other host file.
 * - One project directory per name under <dataDir>/re/<project>: the input binary, revng.yml (the model, which the agent
 *   edits to rename functions, fix prototypes and leave comments) and the artifact cache (XDG_CACHE_HOME inside it).
 * - An input enters the project only if it is an executable format (ELF, PE, Mach-O): a local file outside hidden
 *   directories, or a public https URL (no private or loopback addresses, size capped).
 * - Static analysis only: rev.ng lifts the code, it does not run the binary.
 */
export const RE_ROOT = (): string => join(defaultPaths().dataDir, "re");
const PROJECT = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$/;
/** The vendor's published image (docs.rev.ng initial setup); it runs with no network and sees only the project dir. */
const IMAGE = (): string => "revng/revng";
const OUTPUT_CHARS = 20_000;
const TIMEOUT_MS = 15 * 60_000;
const MAX_INPUT = 256 * 1024 * 1024;
const MAX_REDIRECTS = 5;

export function projectDir(project: string): string {
  if (!PROJECT.test(project)) throw new Error("project: letters, digits, _ . - only, not starting with a dot (it names a directory)");
  const dir = join(RE_ROOT(), project);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** ELF, PE (MZ), Mach-O (32/64, both byte orders) and universal (fat) binaries. */
export function isExecutableFormat(head: Uint8Array): boolean {
  const hex = Buffer.from(head.subarray(0, 4)).toString("hex");
  return hex === "7f454c46" || hex.startsWith("4d5a") || ["feedface", "feedfacf", "cefaedfe", "cffaedfe", "cafebabe", "bebafeca"].includes(hex);
}

/** Loopback, private, link-local, CGNAT, unspecified and unique-local addresses: not reachable through this tool. */
export function isPrivateAddress(ip: string): boolean {
  const v4 = ip.startsWith("::ffff:") ? ip.slice(7) : ip;
  if (isIP(v4) === 4) {
    const [a = 0, b = 0] = v4.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v6 = ip.toLowerCase();
  return v6 === "::" || v6 === "::1" || v6.startsWith("fc") || v6.startsWith("fd") || v6.startsWith("fe8") || v6.startsWith("fe9") || v6.startsWith("fea") || v6.startsWith("feb");
}

async function publicUrl(raw: string): Promise<URL> {
  const url = new URL(raw);
  if (url.protocol !== "https:") throw new Error("input URL must be https");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [host] : (await lookup(host, { all: true })).map((a) => a.address);
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) throw new Error(`input URL host ${host} resolves to a private or loopback address`);
  return url;
}

async function download(raw: string): Promise<{ name: string; data: Buffer }> {
  let url = await publicUrl(raw);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await fetch(url, { redirect: "manual" });
    if (res.status >= 300 && res.status < 400) {
      const next = res.headers.get("location");
      if (next === null) throw new Error(`redirect without location (HTTP ${res.status})`);
      url = await publicUrl(new URL(next, url).toString());
      continue;
    }
    if (!res.ok || res.body === null) throw new Error(`download failed: HTTP ${res.status}`);
    if (Number(res.headers.get("content-length") ?? 0) > MAX_INPUT) throw new Error(`input larger than ${MAX_INPUT} bytes`);
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > MAX_INPUT) throw new Error(`input larger than ${MAX_INPUT} bytes`);
      chunks.push(chunk);
    }
    return { name: basename(url.pathname) || "input.bin", data: Buffer.concat(chunks) };
  }
  throw new Error("too many redirects");
}

function readLocal(input: string): { name: string; data: Buffer } {
  const path = resolve(input);
  if (!existsSync(path)) throw new Error(`input not found: ${path}`);
  const real = realpathSync(path);
  if (real.split(sep).some((part) => part.startsWith("."))) throw new Error("input inside a hidden directory (or a hidden file) is not taken");
  const stat = statSync(real);
  if (!stat.isFile()) throw new Error("input is not a regular file");
  if (stat.size > MAX_INPUT) throw new Error(`input larger than ${MAX_INPUT} bytes`);
  const head = Buffer.alloc(4);
  const fd = openSync(real, "r");
  try {
    readSync(fd, head, 0, 4, 0);
  } finally {
    closeSync(fd);
  }
  if (!isExecutableFormat(head)) throw new Error("input is not an ELF, PE or Mach-O binary");
  return { name: basename(real), data: readFileSync(real) };
}

/** Puts the binary to analyse into the project: a local path is copied, an https URL is downloaded. Returns its file name inside the project. */
export async function importInput(dir: string, input: string): Promise<string> {
  const { name, data } = /^[a-z]+:\/\//i.test(input) ? await download(input) : readLocal(input);
  if (!isExecutableFormat(data.subarray(0, 4))) throw new Error("input is not an ELF, PE or Mach-O binary");
  const file = safeName(name);
  writeFileSync(join(dir, file), data);
  return file;
}

const safeName = (name: string): string => name.replace(/[^A-Za-z0-9_.-]/g, "_").replace(/^\.+/, "") || "input.bin";
const quote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

function exec(file: string, args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string; error?: string }> {
  return new Promise((done) => execFile(file, args, { cwd, timeout: TIMEOUT_MS, maxBuffer: 200_000_000 }, (error, stdout, stderr) => done({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout: String(stdout), stderr: String(stderr), ...(error && typeof error.code !== "number" ? { error: error.message } : {}) })));
}

/**
 * Runs `revng <args>` in the project directory (paths in args are relative to it) inside the container. plain pipes
 * stdout through `revng ptml`, which strips PTML markup into plain C/assembly text. Long output is saved under out/ in
 * the project and the head is returned with that path, for Read.
 */
export async function runRevng(input: { project: string; args: string[]; plain?: boolean; input?: string }): Promise<string> {
  const dir = projectDir(input.project);
  const notes: string[] = [`project dir: ${dir}`];
  if (input.input !== undefined) notes.push(`input copied as ${await importInput(dir, input.input)}`);
  if (input.args.length === 0) return `${notes.join("\n")}\nNo args: nothing run. Try ["quick","artifact","--help"] or ["project","init","<binary>"].`;
  const command = `${["revng", ...input.args].map(quote).join(" ")}${input.plain === true ? " | revng ptml" : ""}`;
  const run = await exec("docker", ["run", "--rm", "--platform", "linux/amd64", "--network", "none", "-v", `${dir}:/work`, "-w", "/work", "-e", "XDG_CACHE_HOME=/work/.cache", IMAGE(), "bash", "-c", `set -o pipefail; export PATH="$PATH:/revng"; ${command}`], dir);
  if (run.error !== undefined && /ENOENT/.test(run.error)) throw new Error("docker is not installed on this host. On macOS: brew install colima docker && colima start (Apple Silicon: colima start --arch x86_64, or with Rosetta), then retry; the first run pulls the revng/revng image.");
  if (/Cannot connect to the Docker daemon|docker daemon is not running/i.test(run.stderr)) throw new Error("Docker is installed but its daemon is not running: start it (colima start) and retry.");
  notes.push(`ran in docker ${IMAGE()}: exit ${run.code}${run.error === undefined ? "" : ` (${run.error})`}`);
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
