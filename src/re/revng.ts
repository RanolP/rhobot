import { execFile } from "node:child_process";
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { get as httpsGet } from "node:https";
import type { IncomingMessage } from "node:http";
import { isIP, type LookupFunction } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import { defaultPaths } from "../config/paths.ts";

/**
 * Reverse engineering with rev.ng (https://docs.rev.ng): its free decompiler pipeline, run as a CLI.
 * - Always inside Docker (the vendor's revng/revng image, linux/amd64; rev.ng runs only on Linux x86-64, Apple Silicon
 *   emulates it). Only the project directory is mounted, so revng's args cannot reach any other host file.
 * - One project directory per name under <dataDir>/re/<project>: the input binary, revng.yml (the model, which the agent
 *   edits to rename functions, fix prototypes and leave comments) and the artifact cache (XDG_CACHE_HOME inside it).
 * - An input enters the project only if it is an executable format (ELF, PE, Mach-O): a local file under Downloads or
 *   the temp dir (not hidden), or a public https URL (the connected address is checked, size capped).
 * - The container runs as the host user with no capabilities, so what it writes in the project dir is the user's.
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

/**
 * Only plainly public unicast addresses pass: IPv4 outside loopback, private, link-local, CGNAT, multicast and reserved
 * ranges; IPv6 only in global unicast 2000::/3 minus NAT64 (64:ff9b::/96 is outside it anyway), 6to4 and Teredo, which
 * embed IPv4. Mapped IPv4 (::ffff:a.b.c.d) is judged as IPv4; every other form (compatible, unspecified) is refused.
 */
export function isPublicAddress(ip: string): boolean {
  const lower = ip.toLowerCase();
  const v4 = lower.startsWith("::ffff:") && isIP(lower.slice(7)) === 4 ? lower.slice(7) : lower;
  if (isIP(v4) === 4) {
    const [a = 0, b = 0] = v4.split(".").map(Number);
    return !(a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19)) || a >= 224);
  }
  if (isIP(lower) !== 6) return false;
  const first = parseInt(lower.split(":")[0] || "0", 16);
  return first >= 0x2000 && first <= 0x3fff && first !== 0x2002 && !lower.startsWith("2001:0:") && !lower.startsWith("2001::");
}

/** The address the socket connects to is checked here, at connect time, so DNS answering differently later (rebinding) cannot slip past. */
const checkedLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, "", 0);
    const list = addresses as LookupAddress[];
    const bad = list.find((a) => !isPublicAddress(a.address));
    if (bad !== undefined || list.length === 0) return callback(new Error(`input URL host ${hostname} resolves to a non-public address`), "", 0);
    if (options.all === true) return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, list);
    const [one] = list;
    return callback(null, one!.address, one!.family);
  });
};

function get(url: URL): Promise<IncomingMessage> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) !== 0 && !isPublicAddress(host)) return Promise.reject(new Error(`input URL host ${host} is not a public address`));
  return new Promise((done, fail) => {
    const req = httpsGet(url, { lookup: checkedLookup, timeout: 60_000 }, done);
    req.on("timeout", () => req.destroy(new Error("download timed out")));
    req.on("error", fail);
  });
}

async function download(raw: string): Promise<{ name: string; data: Buffer }> {
  let url = new URL(raw);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (url.protocol !== "https:") throw new Error("input URL must be https");
    const res = await get(url);
    const status = res.statusCode ?? 0;
    if (status >= 300 && status < 400) {
      res.resume();
      const next = res.headers.location;
      if (next === undefined) throw new Error(`redirect without location (HTTP ${status})`);
      url = new URL(next, url);
      continue;
    }
    if (status < 200 || status >= 300) {
      res.resume();
      throw new Error(`download failed: HTTP ${status}`);
    }
    if (Number(res.headers["content-length"] ?? 0) > MAX_INPUT) {
      res.destroy();
      throw new Error(`input larger than ${MAX_INPUT} bytes`);
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of res as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_INPUT) {
        res.destroy();
        throw new Error(`input larger than ${MAX_INPUT} bytes`);
      }
      chunks.push(chunk);
    }
    return { name: basename(url.pathname) || "input.bin", data: Buffer.concat(chunks) };
  }
  throw new Error("too many redirects");
}

/** Where a local input may come from: the user's Downloads and the temp dir (where received files land), nothing else on the host. */
const INPUT_ROOTS = (): string[] => [join(homedir(), "Downloads"), tmpdir(), "/tmp", "/private/tmp"].flatMap((p) => (existsSync(p) ? [realpathSync(p)] : []));

function readLocal(input: string): { name: string; data: Buffer } {
  const path = resolve(input);
  if (!existsSync(path)) throw new Error(`input not found: ${path}`);
  const real = realpathSync(path);
  if (!INPUT_ROOTS().some((root) => real.startsWith(root + sep))) throw new Error(`a local input must be under ${INPUT_ROOTS().join(" or ")}; pass an https URL otherwise`);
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
  const user = typeof process.getuid === "function" && typeof process.getgid === "function" ? ["--user", `${process.getuid()}:${process.getgid()}`] : [];
  const run = await exec("docker", ["run", "--rm", "--platform", "linux/amd64", "--network", "none", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", ...user, "-v", `${dir}:/work`, "-w", "/work", "-e", "HOME=/work", "-e", "XDG_CACHE_HOME=/work/.cache", IMAGE(), "bash", "-c", `set -o pipefail; export PATH="$PATH:/revng"; ${command}`], dir);
  if (run.error !== undefined && /ENOENT/.test(run.error)) throw new Error("docker is not installed on this host. On macOS: brew install colima docker && colima start (Apple Silicon: colima start --arch x86_64, or with Rosetta), then retry; the first run pulls the revng/revng image.");
  if (/Cannot connect to the Docker daemon|docker daemon is not running/i.test(run.stderr)) throw new Error("Docker is installed but its daemon is not running: start it (colima start) and retry.");
  notes.push(`ran in docker ${IMAGE()}: exit ${run.code}${run.error === undefined ? "" : ` (${run.error})`}`);
  let out = run.stdout;
  if (out.length > OUTPUT_CHARS) {
    mkdirSync(join(dir, "out"), { recursive: true });
    const file = join(dir, "out", `${new Date().toISOString().replace(/[:.]/g, "-")}.txt`);
    writeFileSync(file, out);
    out = `${out.slice(0, OUTPUT_CHARS)}\n… (${run.stdout.length} chars; full output saved as ${relative(dir, file)}: revng_file read it with offset or grep)`;
  }
  const err = run.stderr.trim();
  return [...notes, out, err === "" ? "" : `stderr:\n${err.slice(-4000)}`].filter((s) => s !== "").join("\n");
}

/** A path inside the project dir (relative, no escape through .. or symlinks), for revng_file. */
function projectFile(dir: string, path: string): string {
  const full = resolve(dir, path);
  const real = existsSync(full) ? realpathSync(full) : full;
  const root = realpathSync(dir);
  if (real !== root && !real.startsWith(root + sep)) throw new Error("path must stay inside the project dir");
  return real;
}

/**
 * Reads or edits a text file of a revng project (revng.yml, saved outputs under out/): the agent's built-in file tools do
 * not reach the data dir. read: offset/limit in characters, or grep (a regex) for matching lines with their numbers.
 * replace: the one exact occurrence of old_text becomes new_text (revng.yml edits: names, prototypes, comments).
 */
export function projectFileOp(input: { project: string; path: string; action: "read" | "replace" | "list"; offset?: number; limit?: number; grep?: string; old_text?: string; new_text?: string }): string {
  const dir = projectDir(input.project);
  if (input.action === "list") {
    const walk = (d: string, depth: number): string[] => (depth > 2 ? [] : readdirSync(d, { withFileTypes: true }).filter((e) => e.name !== ".cache").flatMap((e) => (e.isDirectory() ? walk(join(d, e.name), depth + 1) : [`${relative(dir, join(d, e.name))} (${statSync(join(d, e.name)).size} B)`])));
    return walk(projectFile(dir, input.path || "."), 0).join("\n") || "(empty)";
  }
  const file = projectFile(dir, input.path);
  if (!existsSync(file)) throw new Error(`no such file in the project: ${input.path}`);
  const text = readFileSync(file, "utf8");
  if (input.action === "read") {
    if (input.grep !== undefined) {
      const re = new RegExp(input.grep);
      const hits = text.split("\n").flatMap((line, i) => (re.test(line) ? [`${i + 1}: ${line.slice(0, 400)}`] : []));
      return hits.slice(0, 300).join("\n") + (hits.length > 300 ? `\n… ${hits.length - 300} more` : "") || "no match";
    }
    const offset = input.offset ?? 0;
    const limit = Math.min(input.limit ?? OUTPUT_CHARS, 60_000);
    const part = text.slice(offset, offset + limit);
    return offset + limit < text.length ? `${part}\n… (${text.length} chars; next offset ${offset + limit})` : part;
  }
  if (input.old_text === undefined || input.new_text === undefined) throw new Error("replace needs old_text and new_text");
  const at = text.indexOf(input.old_text);
  if (at < 0) throw new Error("old_text not found");
  if (text.indexOf(input.old_text, at + 1) >= 0) throw new Error("old_text occurs more than once; give more context");
  writeFileSync(file, text.slice(0, at) + input.new_text + text.slice(at + input.old_text.length));
  return `Replaced in ${input.path}.`;
}
