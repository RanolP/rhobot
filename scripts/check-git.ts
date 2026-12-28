// Git for check files. A git process costs 15 to 50 ms and a repository made with git five of them, so: a check that is not about
// git answers with fakeGit, and one that is writes its repositories, commits and checkouts straight to disk and reads refs from
// there (rev): real git runs only where it is what the check is about.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { deflateSync, inflateSync } from "node:zlib";
import { runCommand, type Runner } from "../src/supervisor/releases.ts";

/** The text of every file, by its path. */
type Files = Record<string, string>;

/** Where the checkout or bare repository at dir keeps its HEAD (own) and its objects and refs (shared; another place for a linked worktree). */
function gitDirs(dir: string): { own: string; shared: string } {
  const at = join(dir, ".git");
  if (!existsSync(at)) return { own: dir, shared: dir };
  if (statSync(at).isDirectory()) return { own: at, shared: at };
  const own = resolve(dir, readFileSync(at, "utf8").replace(/^gitdir: /, "").trim());
  return { own, shared: resolve(own, readFileSync(join(own, "commondir"), "utf8").trim()) };
}

function putObject(shared: string, type: string, body: Buffer): string {
  const raw = Buffer.concat([Buffer.from(`${type} ${body.length}\0`), body]);
  const sha = createHash("sha1").update(raw).digest("hex");
  const file = join(shared, "objects", sha.slice(0, 2), sha.slice(2));
  if (existsSync(file)) return sha;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, deflateSync(raw));
  return sha;
}

function putTree(shared: string, files: Files): string {
  const entries = new Map<string, { mode: string; sha: string }>(); // by the name git sorts it under: a folder's ends in /
  const folders = new Map<string, Files>();
  for (const [path, text] of Object.entries(files)) {
    const slash = path.indexOf("/");
    if (slash < 0) entries.set(path, { mode: "100644", sha: putObject(shared, "blob", Buffer.from(text)) });
    else folders.set(path.slice(0, slash), { ...folders.get(path.slice(0, slash)), [path.slice(slash + 1)]: text });
  }
  for (const [name, inside] of folders) entries.set(`${name}/`, { mode: "40000", sha: putTree(shared, inside) });
  const sorted = [...entries].sort(([a], [b]) => (a < b ? -1 : 1));
  return putObject(shared, "tree", Buffer.concat(sorted.map(([name, e]) => Buffer.concat([Buffer.from(`${e.mode} ${name.replace(/\/$/, "")}\0`), Buffer.from(e.sha, "hex")]))));
}

/** A commit in the repository at dir whose whole tree is files, on no branch yet (setRef). Returns its sha. */
export function putCommit(dir: string, message: string, files: Files, ...parents: string[]): string {
  const { shared } = gitDirs(dir);
  const who = "t <t@t> 1700000000 +0000";
  return putObject(shared, "commit", Buffer.from(`tree ${putTree(shared, files)}\n${parents.map((p) => `parent ${p}\n`).join("")}author ${who}\ncommitter ${who}\n\n${message}\n`));
}

/** Points a ref (refs/heads/main) at sha, or HEAD at a ref. */
export function setRef(dir: string, ref: string, to: string): void {
  const { own, shared } = gitDirs(dir);
  const file = join(ref === "HEAD" ? own : shared, ref);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, to.startsWith("refs/") ? `ref: ${to}\n` : `${to}\n`);
}

/** What `git rev-parse` answers for HEAD, a full ref name or a sha, a ^ after it for its first parent; undefined for a ref that is not there. */
export function rev(dir: string, name: string): string | undefined {
  const { own, shared } = gitDirs(dir);
  if (name.endsWith("^")) {
    const sha = rev(dir, name.slice(0, -1));
    assert.ok(sha !== undefined, `${name}: nothing there`);
    return /\nparent (\w{40})/.exec(commitText(dir, sha))?.[1];
  }
  if (/^[0-9a-f]{40}$/.test(name)) return name;
  const file = join(name === "HEAD" ? own : shared, name);
  if (existsSync(file)) {
    const text = readFileSync(file, "utf8").trim();
    return text.startsWith("ref: ") ? rev(dir, text.slice(5)) : text;
  }
  const packed = join(shared, "packed-refs");
  return existsSync(packed) ? new RegExp(`^(\\w{40}) ${name}$`, "m").exec(readFileSync(packed, "utf8"))?.[1] : undefined;
}

/** A commit as `git cat-file commit` prints it, one still in an object file of its own (git packs only on a big push or gc). */
export function commitText(dir: string, sha: string): string {
  const raw = inflateSync(readFileSync(join(gitDirs(dir).shared, "objects", sha.slice(0, 2), sha.slice(2))));
  return raw.subarray(raw.indexOf(0) + 1).toString();
}

/** Commits files, the whole tree, on the branch the checkout at path is on, and leaves it clean there. Returns the commit's sha. */
export function commitAll(path: string, message: string, files: Files): string {
  const branch = readFileSync(join(gitDirs(path).own, "HEAD"), "utf8").trim().replace("ref: refs/heads/", "");
  const parent = rev(path, "HEAD");
  const sha = putCommit(path, message, files, ...(parent === undefined ? [] : [parent]));
  checkOut(path, branch, sha, files);
  return sha;
}

/** Leaves the checkout at path on branch, at sha, clean: files, written with the index that `git switch` would. */
export function checkOut(path: string, branch: string, sha: string, files: Files): void {
  setRef(path, `refs/heads/${branch}`, sha);
  setRef(path, "HEAD", `refs/heads/${branch}`);
  const { own, shared } = gitDirs(path);
  const names = Object.keys(files).sort();
  const head = Buffer.alloc(12);
  head.write("DIRC");
  head.writeUInt32BE(2, 4);
  head.writeUInt32BE(names.length, 8);
  const entries = names.map((name) => {
    const file = join(path, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, files[name] ?? "");
    const s = lstatSync(file, { bigint: true });
    const entry = Buffer.alloc((62 + Buffer.byteLength(name) + 8) & ~7);
    const stat = [s.ctimeNs / 1_000_000_000n, s.ctimeNs % 1_000_000_000n, s.mtimeNs / 1_000_000_000n, s.mtimeNs % 1_000_000_000n, s.dev, s.ino, 0o100644n, s.uid, s.gid, s.size];
    stat.forEach((n, i) => entry.writeUInt32BE(Number(BigInt.asUintN(32, n)), i * 4));
    Buffer.from(putObject(shared, "blob", Buffer.from(files[name] ?? "")), "hex").copy(entry, 40);
    entry.writeUInt16BE(Buffer.byteLength(name), 60);
    entry.write(name, 62);
    return entry;
  });
  const body = Buffer.concat([head, ...entries]);
  writeFileSync(join(own, "index"), Buffer.concat([body, createHash("sha1").update(body).digest()]));
}

/** A bare repository at dir whose main holds one commit ("init") of files. Returns that commit's sha. */
export function bareRepo(dir: string, files: Files): string {
  mkdirSync(join(dir, "refs", "heads"), { recursive: true });
  mkdirSync(join(dir, "objects"), { recursive: true });
  const sha = putCommit(dir, "init", files);
  writeFileSync(join(dir, "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(dir, "config"), "[core]\n\trepositoryformatversion = 0\n\tbare = true\n");
  writeFileSync(join(dir, "refs", "heads", "main"), `${sha}\n`);
  return sha;
}

/**
 * What `git clone` of a bareRepo leaves, without its working tree. The host's own git config may sign commits: no check may
 * reach the user's key, so signing is off here, and config (more lines) may set it again with a signer of the check's.
 */
export function cloneRepo(origin: string, path: string, sha: string, config = ""): void {
  const git = join(path, ".git");
  mkdirSync(join(git, "refs", "heads"), { recursive: true });
  mkdirSync(join(git, "refs", "remotes", "origin"), { recursive: true });
  cpSync(join(origin, "objects"), join(git, "objects"), { recursive: true });
  writeFileSync(join(git, "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(git, "refs", "heads", "main"), `${sha}\n`);
  writeFileSync(join(git, "refs", "remotes", "origin", "main"), `${sha}\n`);
  writeFileSync(join(git, "refs", "remotes", "origin", "HEAD"), "ref: refs/remotes/origin/main\n");
  writeFileSync(join(git, "config"), `[core]\n\trepositoryformatversion = 0\n\tbare = false\n[remote "origin"]\n\turl = ${JSON.stringify(origin)}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[user]\n\tname = t\n\temail = t@t\n[commit]\n\tgpgsign = false\n${config}`);
}

/** A clone at path with its working tree, main checked out and clean, of a new bare `${path}.git`. Returns its one commit's sha. */
export function sourceRepo(path: string, files: Files): string {
  const sha = bareRepo(`${path}.git`, files);
  cloneRepo(`${path}.git`, path, sha);
  checkOut(path, "main", sha, files);
  return sha;
}

/** Runs git as the repository's owner, whatever it answers. */
export const gitAt = (cwd: string, ...args: string[]) => runCommand("git", ["-c", "commit.gpgsign=false", "-c", "user.name=user", "-c", "user.email=user@localhost", ...args], cwd);

/** Runs git and returns its output; a failure fails the check. */
export async function git(args: string[], cwd: string): Promise<string> {
  const r = await runCommand("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], cwd);
  assert.equal(r.code, 0, r.output);
  return r.output;
}

/** Real git for a code task, but no list of the machine's processes: what a task leaves running is the leftovers check's. */
export const gitOnly: Runner = async (command, args, cwd, keep) => (command === "/bin/ps" ? { code: 0, output: "" } : runCommand(command, args, cwd, keep));

/** Every file of a commit whose objects are in files of their own. */
function filesAt(shared: string, sha: string): Files {
  const read = (object: string): Buffer => {
    const raw = inflateSync(readFileSync(join(shared, "objects", object.slice(0, 2), object.slice(2))));
    return raw.subarray(raw.indexOf(0) + 1);
  };
  const files: Files = {};
  const walk = (tree: string, under: string) => {
    for (let raw = read(tree); raw.length > 0; ) {
      const end = raw.indexOf(0);
      const [mode, name = ""] = raw.subarray(0, end).toString().split(" ", 2);
      const object = raw.subarray(end + 1, end + 21).toString("hex");
      if (mode === "40000") walk(object, `${under}${name}/`);
      else files[under + name] = read(object).toString();
      raw = raw.subarray(end + 21);
    }
  };
  walk(/^tree (\w{40})/.exec(read(sha).toString())![1]!, "");
  return files;
}

/** What `git worktree add` leaves: a checkout of sha at path, on a new branch, with its own HEAD and index in the clone's git dir. */
function addWorktree(clone: string, path: string, branch: string, sha: string): void {
  const { shared } = gitDirs(clone);
  const own = join(shared, "worktrees", basename(path));
  mkdirSync(own, { recursive: true });
  mkdirSync(path, { recursive: true });
  writeFileSync(join(own, "commondir"), "../..\n");
  writeFileSync(join(own, "gitdir"), `${join(path, ".git")}\n`);
  writeFileSync(join(path, ".git"), `gitdir: ${own}\n`);
  checkOut(path, branch, sha, filesAt(shared, sha));
}

/**
 * gitOnly for a check about one later step of a code task: what comes before it in a clone cloneRepo made a moment ago (nothing to
 * fetch or prune, main the default, a worktree of it), what the base holds, that commits are not signed and where HEAD and the git
 * dir are is answered from disk, the rest by real git. The code-ship check runs every one of these steps with real git.
 */
export const gitOnceCloned: Runner = async (command, all, cwd, keep) => {
  const [dir, args] = all[0] === "-C" ? [all[1] ?? "", all.slice(2)] : [cwd, all];
  const ok = (output = "") => ({ code: 0, output });
  const what = `${command} ${args.join(" ")}`;
  if (what === "git fetch --prune origin" || what === "git worktree prune") return ok();
  if (what === "git symbolic-ref --short refs/remotes/origin/HEAD") return ok("origin/main\n");
  if (what === "git rev-parse --git-common-dir") return ok(`${gitDirs(dir).shared}\n`);
  if (what === "git rev-parse HEAD" || what === "git rev-parse --verify --quiet refs/remotes/origin/main") {
    const sha = rev(dir, args.at(-1) ?? "");
    if (sha !== undefined) return ok(`${sha}\n`);
  }
  const base = () => rev(dir, "refs/remotes/origin/main")!;
  if (what.startsWith("git worktree add -b ") && args[5] === "origin/main") {
    addWorktree(dir, args[4]!, args[3]!, base());
    return ok();
  }
  if (what.startsWith("git show origin/main:")) {
    const text = filesAt(gitDirs(dir).shared, base())[args[1]!.slice("origin/main:".length)];
    return text === undefined ? { code: 128, output: "" } : ok(text);
  }
  if (what === "git config --type=bool --get commit.gpgsign" && !readFileSync(join(gitDirs(dir).shared, "config"), "utf8").includes("gpgsign = true")) return ok("false\n");
  return gitOnly(command, all, cwd, keep);
};

/** The sha every rev-parse of fakeGit answers. */
export const FAKE_SHA = "a".repeat(40);

/** Git as a code task sees it in a repo with one commit and one changed file. A worktree is an empty folder. An unknown command throws. */
export const fakeGit: Runner = async (command, all) => {
  const ok = (output = "") => ({ code: 0, output });
  if (command === "/bin/ps") return ok();
  const args = all[0] === "-C" ? all.slice(2) : all;
  const what = `${command} ${args[0]}`;
  if (what === "git worktree") {
    if (args[1] === "add") mkdirSync(args.at(-2) ?? "", { recursive: true });
    if (args[1] === "remove") rmSync(args.at(-1) ?? "", { recursive: true, force: true });
    return ok();
  }
  if (what === "git rev-parse") return ok(args.includes("--git-common-dir") ? "/nowhere/.git\n" : `${FAKE_SHA}\n`);
  if (what === "git symbolic-ref") return ok("origin/main\n");
  if (what === "git log") return ok("abc1234 a change\n");
  if (what === "git diff") return ok(" f.txt | 1 +\n");
  if (what === "git fetch" || what === "git status" || what === "git branch") return ok();
  // No signing, and no file on the base branch.
  if (what === "git config" || what === "git show") return { code: 1, output: "" };
  throw new Error(`fakeGit knows no ${command} ${args.join(" ")}`);
};

/** A clone for fakeGit: only the folder CodeTasks looks for. */
export const fakeClone = async (_repo: string, path: string): Promise<void> => {
  mkdirSync(join(path, ".git"), { recursive: true });
  mkdirSync(dirname(path), { recursive: true });
};
