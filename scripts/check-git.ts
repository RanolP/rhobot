// Git for check files. A git process costs 15 to 50 ms and a repository made with git five of them, so: a check that is not about
// git answers with fakeGit, and one that is starts from a repository written straight to disk (bareRepo, cloneRepo).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { deflateSync } from "node:zlib";
import { runCommand, type Runner } from "../src/supervisor/releases.ts";

/** A bare repository at dir whose main holds one commit ("init") of files (names without folders). Returns that commit's sha. */
export function bareRepo(dir: string, files: Record<string, string>): string {
  const put = (type: string, body: Buffer): string => {
    const raw = Buffer.concat([Buffer.from(`${type} ${body.length}\0`), body]);
    const sha = createHash("sha1").update(raw).digest("hex");
    mkdirSync(join(dir, "objects", sha.slice(0, 2)), { recursive: true });
    writeFileSync(join(dir, "objects", sha.slice(0, 2), sha.slice(2)), deflateSync(raw));
    return sha;
  };
  mkdirSync(join(dir, "refs", "heads"), { recursive: true });
  mkdirSync(join(dir, "objects"), { recursive: true });
  const entries = Object.keys(files).sort().map((name) => Buffer.concat([Buffer.from(`100644 ${name}\0`), Buffer.from(put("blob", Buffer.from(files[name] ?? "")), "hex")]));
  const who = "t <t@t> 1700000000 +0000";
  const sha = put("commit", Buffer.from(`tree ${put("tree", Buffer.concat(entries))}\nauthor ${who}\ncommitter ${who}\n\ninit\n`));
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

/** A repository at path with its working tree, as `git init` and one commit of files leave it. Returns that commit's sha. */
export function sourceRepo(path: string, files: Record<string, string>): string {
  const sha = bareRepo(`${path}.git`, files);
  cloneRepo(`${path}.git`, path, sha);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(path, name), text);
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
