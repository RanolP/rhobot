import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * The hard stop for node_modules and huge files in a commit (2026-12-07: node_modules with a 366 MB SDK binary got into a
 * commit despite .gitignore, the shared info/exclude and the untrack step, and GitHub refused every push after it). Every
 * object the candidate brings in is checked, not only its tip tree: a commit that adds node_modules and a later one that
 * `git rm --cached`s it still push the blob, and GitHub refuses that history forever. The supervisor runs this file from
 * its own code, never the candidate's, on the deploy gate and before every push, so no agent edit can skip it.
 *
 * `node tree-guard.ts <repo dir> <rev> [<known-good rev>...]` lists the objects of rev that neither origin's refs nor the
 * known-good revs already have (`git rev-list --objects`), prints each offending path and exits 1; 2 when git fails.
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
  // Read whole: an object listing is far past the 20 KB a Runner keeps.
  const list = spawn("git", ["-C", dir, "rev-list", "--objects", rev, "--not", ...known, "--remotes=origin"], { stdio: ["ignore", "pipe", "pipe"] });
  const check = spawn("git", ["-C", dir, "cat-file", "--batch-check=%(objecttype) %(objectsize) %(rest)"], { stdio: ["pipe", "pipe", "pipe"] });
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
    for (const line of offenders) console.log(line);
    process.exit(offenders.length > 0 ? 1 : 0);
  });
}
