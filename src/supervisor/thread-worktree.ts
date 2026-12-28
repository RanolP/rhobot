import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { BOT, must } from "./bot-git.ts";
import { isLink } from "./inside-dir.ts";
import { releaseDir, seedBuildInfo, TS_BUILD_INFO } from "./releases.ts";
import type { Runner } from "./run.ts";
import { readState } from "./state.ts";

/**
 * Where a thread edits rhobot's own source: its own worktree on branch rhobot/thread/<id>, apart from the user's checkout
 * and from every other thread's. (Not rhobot/self/<id>: git refuses that while the old branch rhobot/self exists.)
 */
export const threadWorktree = (dataDir: string, threadId: string) => join(dataDir, "self", "threads", checkedId(threadId));
export const threadBranch = (threadId: string) => `rhobot/thread/${checkedId(threadId)}`;

/** A thread id becomes a directory name and a branch name, so only plain characters pass. */
function checkedId(threadId: string): string {
  if (!/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(threadId) || threadId.endsWith(".lock") || threadId.includes("..")) throw new Error(`thread id ${JSON.stringify(threadId)} cannot name a worktree`);
  return threadId;
}

/**
 * Keeps the shadow-shared pieces out of every worktree's status and commits: node_modules (a symlink at first, a real
 * directory after a fork) and tsc's incremental state (a copy of the good release's). The exclude file lives in the common
 * git dir, shared by all worktrees.
 */
async function excludeShadows(run: Runner, repo: string): Promise<void> {
  const common = resolve(repo, await must(run, ["-C", repo, "rev-parse", "--git-common-dir"], repo));
  const file = join(common, "info", "exclude");
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const lines = new Set(text.split("\n").map((line) => line.trim()));
  const missing = ["node_modules", TS_BUILD_INFO].filter((name) => !lines.has(name));
  if (missing.length === 0) return;
  mkdirSync(join(common, "info"), { recursive: true });
  writeFileSync(file, `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${missing.map((name) => `${name}\n`).join("")}`);
}

/**
 * Creates the thread's worktree when missing: on its branch if that exists, else a new branch at the running good version
 * (HEAD when none is recorded). A clean worktree then merges good in, so a version deployed from elsewhere (the user's own
 * commits) becomes the thread's starting point. Dependencies start shared: node_modules links to the good release's;
 * a dangling link (that release was pruned) is re-pointed at the current good one.
 */
export async function ensureThreadWorktree(run: Runner, repo: string, dataDir: string, threadId: string): Promise<string> {
  const dir = threadWorktree(dataDir, threadId);
  const branchName = threadBranch(threadId);
  const good = readState(dataDir).good;
  const [base] = await Promise.all([good ?? must(run, ["rev-parse", "HEAD"], repo), excludeShadows(run, repo)]);
  let atBase = false; // just made there: nothing to merge
  if (!existsSync(join(dir, ".git"))) {
    const [branch] = await Promise.all([
      run("git", ["-C", repo, "rev-parse", "--verify", "--quiet", `refs/heads/${branchName}`], repo),
      run("git", ["-C", repo, "worktree", "prune"], repo),
    ]);
    atBase = branch.code !== 0;
    await must(run, ["-C", repo, "worktree", "add", ...(atBase ? ["-b", branchName, dir, base] : [dir, branchName])], repo);
  }
  // A merge, not a fast-forward: the branch may hold agent commits good lacks. On a conflict the worktree stays as it was, so
  // the file tools work; selfCommit makes the same merge and hands the agent its conflict markers.
  if (!atBase && (await must(run, ["status", "--porcelain"], dir)) === "" && (await run("git", [...BOT, "merge", "-q", "--no-edit", base], dir)).code !== 0) await must(run, ["merge", "--abort"], dir);
  const modules = join(dir, "node_modules");
  if (good !== undefined) {
    // tsc's incremental state is shadow-shared like node_modules: a private copy of the good release's, never committed.
    seedBuildInfo(releaseDir(dataDir, good), dir);
    // Absent, dangling, or a shared link to an older release: point it at the current good release (when that release has
    // dependencies installed). A link left on an older release lacks dependencies added since, so self_check's typecheck
    // fails on them and never reaches the check stage. A private (forked) directory is the thread's own and stays while the
    // thread's package.json differs from good's; once they match again (the dependency change shipped, or good moved past
    // it) the private copy is just an old install, so it goes back to the shared link.
    const release = releaseDir(dataDir, good);
    const target = join(release, "node_modules");
    const stale = isLink(modules)
      ? !existsSync(modules) || realpathSync(modules) !== (existsSync(target) ? realpathSync(target) : target)
      : existsSync(modules) && sameFile(join(dir, "package.json"), join(release, "package.json"));
    if (existsSync(target) && (stale || !existsSync(modules))) {
      if (isLink(modules)) unlinkSync(modules);
      else if (existsSync(modules)) rmSync(modules, { recursive: true, force: true });
      symlinkSync(target, modules);
    }
  }
  return dir;
}

function sameFile(a: string, b: string): boolean {
  return existsSync(a) && existsSync(b) && readFileSync(a, "utf8") === readFileSync(b, "utf8");
}

/** Drops the thread's worktree and branch (the thread was archived). Missing pieces are fine. */
export async function removeThreadWorktree(run: Runner, repo: string, dataDir: string, threadId: string): Promise<void> {
  const dir = threadWorktree(dataDir, threadId);
  if (isLink(join(dir, "node_modules"))) unlinkSync(join(dir, "node_modules")); // the link, never the shared release it points at
  const removed = await run("git", ["-C", repo, "worktree", "remove", "--force", dir], repo);
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  if (removed.code !== 0) await run("git", ["-C", repo, "worktree", "prune"], repo); // git still lists it, and would keep its branch
  await run("git", ["-C", repo, "branch", "-D", threadBranch(threadId)], repo);
}

/**
 * Removes the worktrees and branches of threads that are gone, as removeThreadWorktree does on archive. An archive that
 * still had deploy layers waiting keeps its worktree for their restack, and nothing removes it once they settle; this
 * sweep (at startup, which every deploy passes through) catches those. keep: a thread still open or with layers waiting.
 * Returns the ids removed.
 */
export async function sweepThreadWorktrees(run: Runner, repo: string, dataDir: string, keep: (threadId: string) => boolean): Promise<string[]> {
  const ids = new Set<string>();
  const root = join(dataDir, "self", "threads");
  if (existsSync(root)) for (const name of readdirSync(root)) ids.add(name);
  const prefix = "rhobot/thread/";
  const refs = await run("git", ["-C", repo, "for-each-ref", "--format=%(refname:short)", `refs/heads/${prefix}`], repo);
  if (refs.code === 0) for (const line of refs.output.split("\n")) if (line.trim().startsWith(prefix)) ids.add(line.trim().slice(prefix.length));
  const removed: string[] = [];
  for (const id of ids) {
    if (keep(id)) continue;
    try {
      await removeThreadWorktree(run, repo, dataDir, id);
      removed.push(id);
    } catch {
      // a name checkedId refuses is not ours to remove
    }
  }
  return removed;
}
