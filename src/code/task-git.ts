// What code tasks (code-tasks.ts) ask of git, apart from when they ask it: the clones, the worktrees and what those hold. Every
// git command line of a task is here or in task-sign.ts and task-push.ts, so real git is needed only to check these three.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { onPath } from "../config/paths.ts";
import type { Runner } from "../supervisor/releases.ts";

/** Where a task's read-only source repos are checked out, inside its worktree. */
export const SOURCES_DIR = ".rhobot-sources";

export async function gitOut(run: Runner, args: string[], cwd: string): Promise<string> {
  const r = await run("git", args, cwd);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")} exited ${r.code}: ${r.output.slice(-1500)}`);
  return r.output.trim();
}

export const headSha = (run: Runner, dir: string): Promise<string> => gitOut(run, ["rev-parse", "HEAD"], dir);

/** The common git dir of a worktree (commits write objects and refs there). */
export const gitDirOf = async (run: Runner, dir: string): Promise<string> => resolve(dir, await gitOut(run, ["rev-parse", "--git-common-dir"], dir));

/** Clones with gh, the host's login. */
export const ghClone =
  (run: Runner) =>
  async (repo: string, path: string): Promise<void> => {
    const r = await run("gh", ["repo", "clone", repo, path, "--", "--quiet"], dirname(path));
    if (r.code !== 0) throw new Error(`gh repo clone ${repo} failed: ${r.output.slice(-1000)}`);
  };

/** Brings a clone up to date with origin and returns the base branch: base, or the remote default when absent. */
export async function refreshClone(run: Runner, clone: string, repo: string, base: string | undefined): Promise<string> {
  await gitOut(run, ["fetch", "--prune", "origin"], clone);
  const [remoteHead] = await Promise.all([base ?? gitOut(run, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], clone).catch(() => "origin/main"), run("git", ["-C", clone, "worktree", "prune"], clone)]);
  const head = base ?? remoteHead.replace(/^origin\//, "");
  await gitOut(run, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${head}`], clone).catch(() => {
    throw new Error(`${repo} has no branch ${head} on origin`);
  });
  return head;
}

/** Where the clone has origin's branch, as a short sha. */
export const originAt = (run: Runner, clone: string, branch: string): Promise<string> => gitOut(run, ["rev-parse", "--short", `refs/remotes/origin/${branch}`], clone);

export const fetchBranch = (run: Runner, clone: string, branch: string): Promise<string> => gitOut(run, ["fetch", "origin", branch], clone);

/** Fetches a pull request's head and returns the ref it is at. */
export async function fetchPr(run: Runner, clone: string, pr: number): Promise<string> {
  const ref = `refs/remotes/origin/pr/${pr}`;
  await gitOut(run, ["fetch", "origin", `+refs/pull/${pr}/head:${ref}`], clone);
  return ref;
}

/** A worktree of clone at dir: on the new branch, or detached when it is undefined. */
export async function addWorktree(run: Runner, clone: string, dir: string, branch: string | undefined, at: string): Promise<void> {
  mkdirSync(dirname(dir), { recursive: true });
  await gitOut(run, ["-C", clone, "worktree", "add", ...(branch === undefined ? ["--detach"] : ["-b", branch]), dir, at], clone);
}

/** Removes a worktree, and the local branch when given. A failure leaves files behind and nothing else. */
export async function removeWorktree(run: Runner, clone: string, dir: string, branch: string | undefined): Promise<void> {
  await run("git", ["-C", clone, "worktree", "remove", "--force", dir], clone);
  if (branch !== undefined) await run("git", ["-C", clone, "branch", "-D", branch], clone);
}

/**
 * Checks another repo's clone out inside the worktree at dir, under SOURCES_DIR (detached, at its default branch): the sandbox
 * reads only the worktree. The clone's info/exclude keeps it out of commits. Returns where it is.
 */
export async function addSource(run: Runner, dir: string, repo: string, source: { clone: string; base: string }): Promise<string> {
  const exclude = join(await gitDirOf(run, dir), "info", "exclude");
  const current = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
  if (!current.split("\n").includes(`/${SOURCES_DIR}/`)) {
    mkdirSync(dirname(exclude), { recursive: true });
    writeFileSync(exclude, `${current}${current === "" || current.endsWith("\n") ? "" : "\n"}/${SOURCES_DIR}/\n`);
  }
  const path = join(dir, SOURCES_DIR, repo.replace("/", "__"));
  await addWorktree(run, source.clone, path, undefined, `origin/${source.base}`);
  return `${path} (origin/${source.base} at ${await gitOut(run, ["rev-parse", "--short", "HEAD"], path)})`;
}

/** A file as origin's branch has it, "" when it has none. */
export async function originFile(run: Runner, clone: string, branch: string, path: string): Promise<string> {
  const r = await run("git", ["show", `origin/${branch}:${path}`], clone, 50_000_000);
  return r.code === 0 ? r.output : "";
}

/** Each as git prints it, or why it could not. */
export type WorktreeFacts = { commits: string; diffstat: string; status: string };
/** Commits, diffstat and uncommitted files of the worktree at dir against its base; undefined when the worktree is gone. */
export async function worktreeFacts(run: Runner, dir: string, base: string): Promise<WorktreeFacts | undefined> {
  if (!existsSync(dir)) return undefined;
  const safe = (args: string[]) => gitOut(run, args, dir).catch((e: unknown) => `(${e instanceof Error ? e.message.slice(0, 200) : String(e)})`);
  const [commits, diffstat, status] = await Promise.all([safe(["log", "--oneline", "--no-decorate", `origin/${base}..HEAD`]), safe(["diff", "--stat", `origin/${base}...HEAD`]), safe(["status", "--porcelain"])]);
  return { commits, diffstat, status };
}

/** What a ship is stopped by: uncommitted files, or no commits over the base ("0"). */
export async function shippable(run: Runner, dir: string, base: string): Promise<{ dirty: boolean; count: string }> {
  const [status, count] = await Promise.all([gitOut(run, ["status", "--porcelain"], dir), gitOut(run, ["rev-list", "--count", `origin/${base}..HEAD`], dir)]);
  return { dirty: status !== "", count };
}

/** The commits up to sha and the files they change against the base, for the ship question. */
export async function shipFacts(run: Runner, dir: string, base: string, sha: string): Promise<{ log: string; files: string }> {
  const [log, files] = await Promise.all([gitOut(run, ["log", "--oneline", "--no-decorate", `origin/${base}..${sha}`], dir), gitOut(run, ["diff", "--stat", `origin/${base}...${sha}`], dir)]);
  return { log, files };
}

/** The git tree of the worktree's files as they are, committed or not (ignored ones left out): the same files give the same tree whatever the commits. Works on a copy of the index, so the agent's staging stays as it was. */
export async function filesTree(run: Runner, dir: string): Promise<string> {
  const scratch = mkdtempSync(join(tmpdir(), "rhobot-index-"));
  try {
    const index = join(scratch, "index");
    // The .git of a worktree is a file that names its own git dir.
    const own = /^gitdir: (.+)$/m.exec(readFileSync(join(dir, ".git"), "utf8"))?.[1];
    if (own === undefined) throw new Error(`${dir}/.git names no git dir`);
    copyFileSync(resolve(dir, own, "index"), index);
    const onCopy = (...args: string[]) => run("env", [`GIT_INDEX_FILE=${index}`, onPath("git"), ...args], dir);
    const added = await onCopy("add", "-A");
    const r = added.code === 0 ? await onCopy("write-tree") : added;
    const tree = r.output.trim();
    if (r.code === 0 && /^[0-9a-f]{40,64}$/.test(tree)) return tree;
    throw new Error(r.output.slice(-300));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
