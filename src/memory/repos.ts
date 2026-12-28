import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { onPath } from "../config/on-path.ts";
import { repoOf } from "../github/reads.ts";
import { runGh, type GhRunner } from "../sources/github.ts";

export type GitResult = { code: number | null; stdout: string; stderr: string };
export type GitRunner = (args: string[], cwd: string) => Promise<GitResult>;

export const runGit: GitRunner = (args, cwd) =>
  new Promise((done) => {
    const child = spawn(onPath("git"), args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c));
    child.stderr.on("data", (c: Buffer) => (stderr += c));
    child.on("error", (error) => done({ code: null, stdout, stderr: error.message }));
    child.on("close", (code) => done({ code, stdout, stderr }));
  });

/** A list of files as a reader can take it: an import changes thousands at once. */
const brief = (files: string, max = 60): string => {
  const lines = files.split("\n");
  return lines.length <= max ? files : [...lines.slice(0, max), `… ${lines.length - max} more`].join("\n");
};

const PREFIX =/^[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)*$/;

/**
 * A folder of the memory bundle kept as its own git repository (a private GitHub repo cloned in place), so one part of
 * the memory (a taste library, say) can live and be shared on its own. The folder stays inside the bundle, so search,
 * recall and memory_write see it like any other concept; only the methods here touch git.
 */
export class MemoryRepos {
  readonly #root: string;
  readonly #gh: GhRunner;
  readonly #git: GitRunner;

  constructor(root: string, options: { gh?: GhRunner; git?: GitRunner } = {}) {
    this.#root = resolve(root);
    this.#gh = options.gh ?? runGh;
    this.#git = options.git ?? runGit;
  }

  #dir(prefix: string): string {
    if (!PREFIX.test(prefix)) throw new Error(`prefix must be a folder path of lowercase names (a-z, 0-9, -), got "${prefix}"`);
    const dir = resolve(this.#root, prefix);
    if (!dir.startsWith(this.#root + sep)) throw new Error(`prefix leaves the memory: ${prefix}`);
    return dir;
  }

  async #run(args: string[], cwd: string): Promise<string> {
    const r = await this.#git(args, cwd);
    if (r.code !== 0) throw new Error(`git ${args.join(" ")} exited ${String(r.code)}: ${(r.stderr || r.stdout).slice(0, 500)}`);
    return r.stdout;
  }

  /** A new private repository outside the memory (a code project). Its README gives it the first commit a code task branches from. */
  async create(repoInput: string): Promise<string> {
    const repo = repoOf(repoInput);
    const made = await this.#gh(["repo", "create", repo, "--private", "--add-readme"]);
    if (made.missing) throw new Error("gh is not installed; install it and run gh auth login");
    if (made.code !== 0) throw new Error(`gh repo create ${repo} --private --add-readme exited ${String(made.code)}: ${(made.stderr || made.stdout).slice(0, 500)}`);
    return `Created private https://github.com/${repo} with a README. No memory folder is linked to it.`;
  }

  /** Make a linked folder plain memory again: its files stay, only the clone's .git goes. Commits that are not on GitHub now (asked, not remembered) stop it, and so does a repository that cannot be reached. */
  async unlink(prefix: string): Promise<string> {
    const dir = this.#dir(prefix);
    if (!existsSync(join(dir, ".git"))) throw new Error(`${prefix}/ is not linked to a repository`);
    await this.#run(["fetch", "--prune", "origin"], dir);
    const unpushed = (await this.#run(["rev-list", "--count", "--all", "--not", "--remotes=origin"], dir)).trim();
    if (unpushed !== "0") throw new Error(`${prefix}/ has ${unpushed} commit(s) that are not on the remote; push them first`);
    rmSync(join(dir, ".git"), { recursive: true });
    return `${prefix}/ is no longer linked; its files stay as ordinary memory and the GitHub repository is untouched.`;
  }

  /** Create repo on GitHub as private when it does not exist, then clone it into the memory folder prefix (absent or empty). */
  async link(prefix: string, repoInput: string): Promise<string> {
    const dir = this.#dir(prefix);
    const repo = repoOf(repoInput);
    if (existsSync(join(dir, ".git"))) throw new Error(`${prefix}/ is already a git repository`);
    if (existsSync(dir) && readdirSync(dir).length > 0) throw new Error(`${prefix}/ already has files; move them out first, link, then write them back`);
    const view = await this.#gh(["repo", "view", repo, "--json", "name"]);
    if (view.missing) throw new Error("gh is not installed; install it and run gh auth login");
    let created = false;
    if (view.code !== 0) {
      const made = await this.#gh(["repo", "create", repo, "--private"]);
      if (made.code !== 0) throw new Error(`gh repo create ${repo} --private exited ${String(made.code)}: ${(made.stderr || made.stdout).slice(0, 500)}`);
      created = true;
    }
    mkdirSync(dirname(dir), { recursive: true });
    await this.#run(["clone", `https://github.com/${repo}.git`, dir], this.#root);
    return `${created ? `Created private ${repo} and cloned` : `Cloned existing ${repo}`} into memory ${prefix}/. Write concepts under ${prefix}/ with memory_write; publish with memory_repo push after the user approves.`;
  }

  /** Changed files not yet pushed (git status --short) and commits ahead of the remote. */
  async status(prefix: string): Promise<string> {
    const dir = this.#dir(prefix);
    if (!existsSync(join(dir, ".git"))) throw new Error(`${prefix}/ is not linked to a repository; use memory_repo link`);
    const changed = (await this.#run(["status", "--short"], dir)).trimEnd();
    const ahead = (await this.#git(["rev-list", "--count", "@{u}..HEAD"], dir)).stdout.trim();
    return [changed === "" ? "no uncommitted changes" : brief(changed),`unpushed commits: ${ahead === "" ? "unknown (no upstream yet)" : ahead}`].join("\n");
  }

  /** Bring in remote commits (made by a code task or another machine), replaying local commits on top and keeping uncommitted notes. */
  async pull(prefix: string): Promise<string> {
    const dir = this.#dir(prefix);
    if (!existsSync(join(dir, ".git"))) throw new Error(`${prefix}/ is not linked to a repository; use memory_repo link`);
    const before = (await this.#run(["rev-parse", "HEAD"], dir)).trim();
    await this.#run(["-c", "commit.gpgsign=false", "pull", "--rebase", "--autostash"], dir);
    const after = (await this.#run(["rev-parse", "HEAD"], dir)).trim();
    if (before === after) return "Already up to date.";
    const changed = (await this.#run(["diff", "--stat", before, after], dir)).trim();
    return `Pulled ${before.slice(0, 7)}..${after.slice(0, 7)}:\n${changed}`;
  }

  /** Commit every change under prefix with message and push it. */
  async push(prefix: string, message: string): Promise<string> {
    const dir = this.#dir(prefix);
    if (!existsSync(join(dir, ".git"))) throw new Error(`${prefix}/ is not linked to a repository; use memory_repo link`);
    if (message.trim() === "") throw new Error("message must not be empty");
    await this.#run(["add", "-A"], dir);
    const staged = (await this.#run(["diff", "--cached", "--name-status"], dir)).trim();
    // The user's global git config may sign commits with a gpg this process cannot reach; memory commits are unsigned.
    if (staged !== "") await this.#run(["-c", "commit.gpgsign=false", "commit", "-m", message.trim()], dir);
    await this.#run(["push", "-u", "origin", "HEAD"], dir);
    return staged === "" ? "Nothing new to commit; pushed any earlier commits." : `Pushed:\n${brief(staged)}`;
  }
}
