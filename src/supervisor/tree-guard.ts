import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultPaths } from "../config/paths.ts";
import { onPath } from "../config/on-path.ts";

/**
 * The hard stop for node_modules and huge files in a commit (2026-12-07: node_modules with a 366 MB SDK binary got into a
 * commit despite .gitignore, the shared info/exclude and the untrack step, and GitHub refused every push after it). Every
 * object the candidate brings in is checked, not only its tip tree: a commit that adds node_modules and a later one that
 * `git rm --cached`s it still push the blob, and GitHub refuses that history forever. The supervisor runs this file from
 * its own code, never the candidate's, on the deploy gate and before every push, so no agent edit can skip it.
 *
 * `node tree-guard.ts <repo dir> <rev> [<known-good rev>...]` lists the objects of rev that neither origin's refs nor the
 * known-good revs already have (`git rev-list --objects`), and the lines those commits add (`git log -p`) for private data
 * (contentOffenders), prints each offending path and exits 1; 2 when git fails.
 */
export const MAX_BLOB_BYTES = 50 * 1024 * 1024;

/**
 * Offenders in `git cat-file --batch-check='%(objecttype) %(objectsize) %(rest)'` output over `git rev-list --objects`:
 * any path with a node_modules segment (reported once, cut at that segment) and any blob over maxBytes.
 */
export function objectOffenders(batchCheck: string, maxBytes = MAX_BLOB_BYTES): string[] {
  const out = new Set<string>();
  for (const line of batchCheck.split("\n")) {
    const match = /^(\S+) (\d+) ?(.*)$/.exec(line);
    if (match === null) continue;
    const [, type, size, path = ""] = match;
    const segments = path.split("/");
    const at = segments.indexOf("node_modules");
    if (path !== "" && at >= 0) out.add(`${segments.slice(0, at + 1).join("/")} (node_modules is never committed)`);
    else if (type === "blob" && Number(size) > maxBytes) out.add(`${path} (${(Number(size) / 1024 / 1024).toFixed(1)} MB, over ${maxBytes / 1024 / 1024} MB)`);
  }
  return [...out];
}

/**
 * Code and private data never mix (the operator's rule, 2026-12-09): the repo is pushed to GitHub, so what rhobot learned
 * from conversations stays in its data dir. Provenance of a rule (which message, what the user said) belongs to memory and
 * the correction ledger, never to a comment or a prompt in the repo.
 */
const CONVERSATION_IDS: [RegExp, string][] = [
  [/\bmsg\s+#?(?:\d{3,}|[0-9a-f]{8})\b/i, "conversation message id"],
  [/\b(?:event|eventId|thread)\s+#?[0-9a-f]{8}\b/i, "conversation event/thread id"],
  [/(?<=^|[\s(])[0-9a-f]{8}\s+["“]/,"conversation id with a quote"],
];
export const SECRETS: [RegExp, string][] = [
  [/\b\d{8,10}:AA[A-Za-z0-9_-]{30,}/, "Telegram bot token"],
  [/\bsk-(?:ant-)?[A-Za-z0-9_-]{32,}/, "API key"],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{40,})/, "GitHub token"],
  [/\bAKIA[0-9A-Z]{16}\b/, "AWS key"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/, "Slack token"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "private key"],
];
/** Files that hold rhobot's runtime data, never source: a copy of them in the repo is a leak whatever they contain. */
const DATA_PATH = /^(?:data|memory)\/|(?:^|\/)\.env(?:\.|$)|(?:^|\/)(?:secrets|telegram-dm)\.json$/;

/**
 * The operator's own private words (company, colleagues, emails, chat ids): the `- ` bullets of the memory note
 * private/terms.md, which rhobot keeps up itself (memory_write), never in code.
 */
export const PRIVATE_TERMS_NOTE = "private/terms.md";
export function privateTerms(dataDir: string): string[] {
  const file = join(dataDir, "memory", PRIVATE_TERMS_NOTE);
  if (!existsSync(file)) return [];
  const body = readFileSync(file, "utf8").replace(/^---\n[\s\S]*?\n---\n/, ""); // the note's frontmatter has its own lists
  return body.split("\n").flatMap((l) => (/^- /.test(l) ? [l.slice(2).replace(/^`|`$/g, "").trim()] : [])).filter((t) => t.length >= 3);
}

const mask = (s: string) => (s.length <= 6 ? s : `${s.slice(0, 4)}…`);

/**
 * Offenders in the lines a `git log -p` patch adds: a data file, a conversation id, a secret, or a private term, each as
 * `path: what (match)`, once per path and kind. Removed and context lines are not read, so cleaning a file up passes.
 */
export function contentOffenders(patch: string, terms: readonly string[] = []): string[] {
  const out = new Set<string>();
  const lowered = terms.map((t) => t.toLowerCase());
  let path = "";
  let prev = "";
  // A commit's message (the lines between `commit <sha>` and its first diff) is published as much as its code is.
  let message = "";
  for (const line of patch.split("\n")) {
    const header = prev.startsWith("--- ");
    prev = line;
    if (/^commit [0-9a-f]+$/.test(line)) {
      message = `commit ${line.slice(7, 14)} message`;
      path = "";
      continue;
    }
    if (line.startsWith("diff --git ")) {
      path = "";
      message = "";
    }
    if (header && line.startsWith("+++ ")) {
      path = line.startsWith("+++ b/") ? line.slice(6) : "";
      if (path !== "" && DATA_PATH.test(path)) out.add(`${path}: runtime data file`);
      continue;
    }
    if (message === "" && (!line.startsWith("+") || path === "" || path === "pnpm-lock.yaml")) continue;
    const text = message !== "" ? line : line.slice(1);
    const where = message !== "" ? message : path;
    for (const [pattern, what] of CONVERSATION_IDS) {
      const m = pattern.exec(text);
      if (m !== null) out.add(`${where}: ${what} (${m[0].trim()})`);
    }
    for (const [pattern, what] of SECRETS) {
      const m = pattern.exec(text);
      if (m !== null) out.add(`${where}: ${what} (${mask(m[0])})`);
    }
    const low = text.toLowerCase();
    lowered.forEach((t, i) => {
      if (low.includes(t)) out.add(`${where}: private term (${mask(terms[i] ?? t)})`);
    });
  }
  return [...out];
}

/** Reads a git command's whole stdout (a listing or a patch is far past the 20 KB a Runner keeps). */
function gitOut(dir: string, args: string[], input?: NodeJS.ReadableStream): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(onPath("git"), ["-C", dir, ...args], { stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    if (input !== undefined && child.stdin !== null) input.pipe(child.stdin);
    const chunks: Buffer[] = [];
    let err = "";
    child.stdout?.on("data", (c: Buffer) => chunks.push(c));
    child.stderr?.on("data", (c: Buffer) => (err += c.toString()));
    child.on("error", (e) => resolve({ code: null, out: "", err: e.message }));
    child.on("close", (code) => resolve({ code, out: Buffer.concat(chunks).toString("utf8"), err }));
  });
}

const main = process.argv[1];
if (main !== undefined && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(main)) {
  const [dir, rev, ...known] = process.argv.slice(2);
  if (dir === undefined || rev === undefined) {
    console.error("usage: node tree-guard.ts <repo dir> <rev> [<known-good rev>...]");
    process.exit(2);
  }
  const fail = (message: string): never => {
    console.error(message);
    process.exit(2);
  };
  const patched = gitOut(dir, ["log", "-p", "--no-color", "--no-ext-diff", "--format=commit %H%n%B", rev, "--not", ...known, "--remotes=origin"]);
  // Read whole: an object listing is far past the 20 KB a Runner keeps.
  const list = spawn(onPath("git"), ["-C", dir, "rev-list", "--objects", rev, "--not", ...known, "--remotes=origin"], { stdio: ["ignore", "pipe", "pipe"] });
  const check = spawn(onPath("git"), ["-C", dir, "cat-file", "--batch-check=%(objecttype) %(objectsize) %(rest)"], { stdio: ["pipe", "pipe", "pipe"] });
  list.stdout.pipe(check.stdin);
  let stderr = "";
  list.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  check.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const chunks: Buffer[] = [];
  check.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
  list.on("error", (error) => fail(`git rev-list failed: ${error.message}`));
  check.on("error", (error) => fail(`git cat-file failed: ${error.message}`));
  const listed = new Promise<number | null>((resolve) => list.on("close", resolve));
  check.on("close", async (code) => {
    const listCode = await listed;
    if (listCode !== 0 || code !== 0) fail(`git rev-list --objects ${rev} exited ${listCode}, cat-file exited ${code}: ${stderr.trim()}`);
    const offenders = objectOffenders(Buffer.concat(chunks).toString("utf8"));
    const patch = await patched;
    if (patch.code !== 0) fail(`git log -p ${rev} exited ${patch.code}: ${patch.err.trim()}`);
    offenders.push(...contentOffenders(patch.out, privateTerms(defaultPaths().dataDir)));
    for (const line of offenders) console.log(line);
    process.exit(offenders.length > 0 ? 1 : 0);
  });
}
