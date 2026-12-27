import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join, relative, resolve, isAbsolute, sep } from "node:path";
import { homedir, tmpdir } from "node:os";
import { gate, releaseDir, seedBuildInfo, treeCheck, TS_BUILD_INFO, type Runner } from "./releases.ts";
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

/** Bot commits are unsigned and authored by rhobot, so they never need the user's signing key. */
const BOT = ["-c", "commit.gpgsign=false", "-c", "user.name=rhobot", "-c", "user.email=rhobot@localhost"];

const must = async (run: Runner, args: string[], cwd: string): Promise<string> => {
  const r = await run("git", args, cwd);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")} exited ${r.code}: ${r.output.slice(-2000)}`);
  return r.output.trim();
};

const isLink = (path: string): boolean => {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
};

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
  const base = good ?? (await must(run, ["rev-parse", "HEAD"], repo));
  await excludeShadows(run, repo);
  if (!existsSync(join(dir, ".git"))) {
    await run("git", ["-C", repo, "worktree", "prune"], repo);
    const branch = await run("git", ["-C", repo, "rev-parse", "--verify", "--quiet", `refs/heads/${branchName}`], repo);
    await must(run, ["-C", repo, "worktree", "add", ...(branch.code === 0 ? [dir, branchName] : ["-b", branchName, dir, base])], repo);
  }
  // A merge, not a fast-forward: the branch may hold agent commits good lacks. On a conflict the worktree stays as it was, so
  // the file tools work; selfCommit makes the same merge and hands the agent its conflict markers.
  if ((await must(run, ["status", "--porcelain"], dir)) === "" && (await run("git", [...BOT, "merge", "-q", "--no-edit", base], dir)).code !== 0) await must(run, ["merge", "--abort"], dir);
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
  await run("git", ["-C", repo, "worktree", "remove", "--force", dir], repo);
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  await run("git", ["-C", repo, "worktree", "prune"], repo);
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

/**
 * Fork at the moment of modification, before the write: a write under node_modules replaces the shared link with a private
 * APFS clone of what it pointed at (a plain copy where cloning is unavailable), so the shared release is never touched.
 */
export async function forkBeforeWrite(run: Runner, worktree: string, path: string): Promise<void> {
  const modules = join(worktree, "node_modules");
  if (!isLink(modules) || !insideDir(modules, path)) return;
  const target = realpathSync(modules);
  unlinkSync(modules);
  const clone = await run("cp", ["-cR", target, modules], worktree);
  if (clone.code !== 0) {
    rmSync(modules, { recursive: true, force: true });
    const copy = await run("cp", ["-R", target, modules], worktree);
    if (copy.code !== 0) throw new Error(`cp -R ${target} exited ${copy.code}: ${copy.output.slice(-1000)}`);
  }
}

/** After package.json or pnpm-lock.yaml changed: the thread needs its own dependencies, so the shared link becomes a private pnpm install (not frozen: the edit is the point). */
export async function forkAfterWrite(run: Runner, worktree: string, path: string): Promise<void> {
  const resolved = resolve(worktree, path);
  if (resolved !== join(worktree, "package.json") && resolved !== join(worktree, "pnpm-lock.yaml")) return;
  const modules = join(worktree, "node_modules");
  if (isLink(modules)) unlinkSync(modules);
  const r = await run("pnpm", ["install"], worktree);
  if (r.code !== 0) throw new Error(`pnpm install exited ${r.code}: ${r.output.slice(-2000)}`);
}

/**
 * Commits every change in the worktree (none is fine: HEAD is deployed as is), merges the running good version in so a
 * commit deployed meanwhile (the user's own) is kept, and returns the sha to deploy. A merge conflict stays in
 * the worktree as conflict markers for the agent to resolve; the next call commits the resolution.
 */
export async function selfCommit(run: Runner, worktree: string, dataDir: string, message: string, opts: { squash?: boolean } = {}): Promise<{ sha: string; committed: boolean }> {
  // Ignore rules do not apply to tracked files: once node_modules got into a commit (72ffd2f, 2026-12-07) every later
  // add -A kept committing it and GitHub refused the 366 MB SDK binary. Untrack it on every commit, whatever the history says.
  // .tsbuildinfo likewise: every typecheck rewrites it, so a tracked copy made each thread's deploy conflict with the others'.
  // add -A would mark a conflicted file resolved with its markers still in it.
  const unmerged = (await must(run, ["diff", "--name-only", "--diff-filter=U"], worktree)).split("\n").filter((file) => file !== "" && existsSync(join(worktree, file)) && /^(<<<<<<<|>>>>>>>) /m.test(readFileSync(join(worktree, file), "utf8")));
  if (unmerged.length > 0) throw new Error(`conflict markers are still in ${unmerged.join(", ")}; nothing was deployed. Resolve each with Edit, keeping both sides' intent, then call self_deploy again.`);
  await must(run, ["add", "-A"], worktree);
  await must(run, ["rm", "-r", "-q", "--cached", "--ignore-unmatch", "node_modules", TS_BUILD_INFO], worktree);
  const staged = await run("git", ["diff", "--cached", "--quiet"], worktree);
  const merging = (await run("git", ["rev-parse", "-q", "--verify", "MERGE_HEAD"], worktree)).code === 0; // a conflict resolved since the last call
  const committed = staged.code === 1 || merging;
  if (committed) await must(run, [...BOT, "commit", "-q", "-m", message], worktree);
  const good = readState(dataDir).good;
  if (good !== undefined) {
    const merged = await run("git", [...BOT, "merge", "-q", "--no-edit", good], worktree);
    if (merged.code !== 0) {
      const files = await run("git", ["diff", "--name-only", "--diff-filter=U"], worktree);
      throw new Error(`merging the running version ${good} into your commit conflicts; nothing was deployed. These files now hold conflict markers (<<<<<<< yours, >>>>>>> running version): ${files.output.trim().split("\n").join(", ")}. Resolve each with Edit, keeping both sides' intent, then call self_deploy again.`);
    }
    // No layer of this thread waits: whatever the branch holds past the running version was never deployed (a failed or
    // refused try), so it becomes one fresh commit on good. A commit the deploy gate refused (a private id, a huge blob)
    // then leaves the history once the agent edits it out, without anyone rewriting git by hand.
    if (opts.squash === true && (await must(run, ["rev-parse", "HEAD"], worktree)) !== (await must(run, ["rev-parse", good], worktree))) {
      await must(run, ["reset", "-q", "--soft", good], worktree);
      await must(run, [...BOT, "commit", "-q", "--allow-empty", "-m", message], worktree);
      return { sha: await must(run, ["rev-parse", "HEAD"], worktree), committed: true };
    }
  }
  return { sha: await must(run, ["rev-parse", "HEAD"], worktree), committed };
}

/**
 * selfCommit, then the gate's tree guard on the result, before anyone is asked to approve it: a refusal found only after the
 * approval costs the user a second one. A refused commit is taken back (its edits stay in the worktree, uncommitted), so the
 * fix does not land on top of it, with layers waiting below too.
 */
export async function selfCommitClean(run: Runner, node: string, worktree: string, dataDir: string, message: string, opts: { squash?: boolean } = {}): Promise<{ sha: string; committed: boolean }> {
  const before = await must(run, ["rev-parse", "HEAD"], worktree);
  const result = await selfCommit(run, worktree, dataDir, message, opts);
  const good = readState(dataDir).good;
  const tree = await treeCheck(run, node, worktree, result.sha, good === undefined ? [] : [good]);
  if (tree.ok) return result;
  await must(run, ["reset", "-q", before], worktree);
  throw new Error(`nothing was deployed and nobody was asked. Your edits are still in the worktree, uncommitted: edit out what is named below, then call self_deploy again.\n${tree.reason}`);
}

/**
 * What deploying sha would change against the running good version: every commit and the files they touch, so the user
 * approves the whole delta, not only the newest commit's message.
 */
export async function selfDelta(run: Runner, worktree: string, good: string | undefined, sha: string): Promise<string> {
  const range = good === undefined ? ["-1", sha] : [`${good}..${sha}`];
  const log = await must(run, ["log", "--oneline", ...range], worktree);
  const stat = good === undefined ? "" : await must(run, ["diff", "--stat", good, sha], worktree);
  const diff = good === undefined ? "" : (await run("git", ["diff", "-U0", good, sha, "--", "*.ts", "*.tsx"], worktree)).output;
  const symbols = changedSymbols(diff);
  return [log, stat, symbols === "" ? "" : `changed symbols:\n${symbols}`].filter((part) => part !== "").join("\n");
}

// Top-level only (no indent): a local const inside a function is noise; its enclosing function comes from the hunk header.
const DECL = /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:function\*?|class|interface|type|enum|const|let)\s+([A-Za-z_$][\w$]*)/;

/**
 * Per TypeScript file, the declarations a unified diff touches (declared, removed, or enclosing a changed hunk), one line per
 * file like "src/x.ts: foo, Bar", so a reviewer sees which functions and types moved without reading the whole diff.
 */
export function changedSymbols(diff: string, maxFiles = 15, maxNames = 8): string {
  const files = new Map<string, Set<string>>();
  let names: Set<string> | undefined;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      const path = line.slice(4).replace(/^b\//, "");
      names = path === "/dev/null" ? undefined : new Set();
      if (names !== undefined) files.set(path, names);
    } else if (line.startsWith("--- ") || names === undefined) {
      continue;
    } else if (line.startsWith("@@")) {
      const m = DECL.exec(line.replace(/^@@[^@]*@@ ?/, ""));
      if (m?.[1] !== undefined) names.add(m[1]);
    } else if (line.startsWith("+") || line.startsWith("-")) {
      const m = DECL.exec(line.slice(1));
      if (m?.[1] !== undefined) names.add(m[1]);
    }
  }
  const rows = [...files].filter(([, set]) => set.size > 0);
  const out = rows.slice(0, maxFiles).map(([path, set]) => {
    const list = [...set];
    return `${path}: ${list.slice(0, maxNames).join(", ")}${list.length > maxNames ? ` +${list.length - maxNames}` : ""}`;
  });
  if (rows.length > maxFiles) out.push(`+${rows.length - maxFiles} files`);
  return out.join("\n");
}

/**
 * The deploy gate's typecheck and check script, run in the thread's worktree as it stands (uncommitted edits included), so
 * the agent can see a failure before asking to deploy. Like the gate, it runs only the check files that have not passed yet
 * on what they would read now, and the gate then takes these passes. The probe stays with the supervisor: it loads the live wiring. ran is the check script's closing line: which
 * files ran, why those, and each one's time, so a slow run says what was slow.
 */
export async function selfCheck(run: Runner, node: string, worktree: string, good: string | undefined): Promise<{ ok: true; stages: string[]; ran?: string } | { ok: false; stage: string; reason: string }> {
  const stages = ["typecheck", "check"];
  let ran: string | undefined;
  const noting: Runner = async (command, args, cwd) => {
    const result = await run(command, args, cwd);
    if (args[0] === "scripts/check.ts") ran = /^check: \d+\/\d+ files passed.*$/m.exec(result.output)?.[0];
    return result;
  };
  const result = await gate(noting, node, worktree, stages, good === undefined ? [] : [good]);
  return result.ok ? { ok: true, stages, ...(ran === undefined ? {} : { ran }) } : result;
}

/**
 * The tree selfCommit would commit from the worktree as it stands, written through an index of its own so the real one (a
 * half-resolved merge too) is not touched. undefined when git cannot say: a stamp is a record, never a reason to stop.
 */
export async function worktreeTree(run: Runner, worktree: string): Promise<string | undefined> {
  const dir = mkdtempSync(join(tmpdir(), "rhobot-index-"));
  const git = (...args: string[]) => run("env", [`GIT_INDEX_FILE=${join(dir, "index")}`, "git", ...args], worktree);
  try {
    for (const args of [["read-tree", "HEAD"], ["add", "-A"], ["rm", "-r", "-q", "--cached", "--ignore-unmatch", "node_modules", TS_BUILD_INFO]]) if ((await git(...args)).code !== 0) return undefined;
    const tree = await git("write-tree");
    return tree.code === 0 ? tree.output.trim() : undefined;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A thread's latest self_check: the tree it ran on, and the stage that failed when one did. */
export type CheckedTree = { tree: string; failed?: string };

/**
 * Whether self_check saw what a deploy asks for: passed or failed on this very tree, stale (it ran on another one: edited
 * since, or the running version was merged in), none (it never ran).
 */
export async function checkStamp(run: Runner, worktree: string, sha: string, last: CheckedTree | undefined): Promise<"passed" | "failed" | "stale" | "none"> {
  if (last === undefined) return "none";
  const tree = await run("git", ["rev-parse", `${sha}^{tree}`], worktree);
  if (tree.code !== 0 || tree.output.trim() !== last.tree) return "stale";
  return last.failed === undefined ? "passed" : "failed";
}

/** A discarded deploy leaves nothing behind: the thread's worktree and branch go back to the running good version. */
export async function selfDiscard(run: Runner, worktree: string, good: string): Promise<void> {
  await must(run, ["reset", "-q", "--hard", good], worktree);
  await must(run, ["clean", "-q", "-fd"], worktree);
}

/** One layer's size for the stack log, e.g. "3 files +40 −12"; empty when git cannot tell. */
export async function layerStat(run: Runner, worktree: string, base: string | undefined, sha: string): Promise<string> {
  const r = await run("git", ["diff", "--shortstat", base ?? `${sha}^`, sha], worktree);
  if (r.code !== 0) return "";
  const n = (re: RegExp) => Number(re.exec(r.output)?.[1] ?? 0);
  const files = n(/(\d+) files? changed/);
  return files === 0 ? "" : `${files} files +${n(/(\d+) insertions?/)} −${n(/(\d+) deletions?/)}`;
}

/** True when commit a is b or one of b's ancestors (b carries a's change). */
export async function isAncestor(run: Runner, worktree: string, a: string, b: string): Promise<boolean> {
  return (await run("git", ["merge-base", "--is-ancestor", a, b], worktree)).code === 0;
}

/**
 * Restack after a middle layer of a stacked deploy is discarded: drops the commits of (drop.base, drop.sha] and replays every
 * layer above (shas bottom first), then whatever the branch holds past the top layer, onto drop.base. Uncommitted edits are
 * stashed and put back. Returns the layers' new shas in order, or undefined when a replay conflicts: then the branch is left
 * at drop.base and the layers above are gone too.
 */
export async function selfRestack(run: Runner, worktree: string, drop: { base: string; sha: string }, above: string[]): Promise<string[] | undefined> {
  const branch = await must(run, ["symbolic-ref", "--short", "HEAD"], worktree);
  const tip = await must(run, ["rev-parse", "HEAD"], worktree);
  const dirty = (await must(run, ["status", "--porcelain"], worktree)) !== "";
  if (dirty) await must(run, ["stash", "push", "-u", "-q", "-m", "rhobot restack"], worktree);
  let onto = drop.base;
  let prev = drop.sha;
  const shas: string[] = [];
  const replay = async (upTo: string): Promise<boolean> => {
    const r = await run("git", [...BOT, "rebase", "-q", "--onto", onto, prev, upTo], worktree);
    if (r.code !== 0) {
      await run("git", ["rebase", "--abort"], worktree);
      return false;
    }
    onto = await must(run, ["rev-parse", "HEAD"], worktree);
    prev = upTo;
    return true;
  };
  let ok = true;
  for (const sha of above) {
    if (!(await replay(sha))) {
      ok = false;
      break;
    }
    shas.push(onto);
  }
  if (ok && tip !== prev && (await isAncestor(run, worktree, prev, tip))) await replay(tip);
  await must(run, ["checkout", "-q", "-B", branch, ok ? onto : drop.base], worktree);
  if (dirty && (await run("git", ["stash", "pop", "-q"], worktree)).code !== 0) console.error(`self-deploy restack: uncommitted edits stay in git stash of ${worktree}`);
  return ok ? shas : undefined;
}

/**
 * Permission for a built-in file tool. Reads inside the worktree never reach this (the SDK allows them in its working
 * directories), except under a node_modules symlink, which the SDK resolves to outside the worktree: those reads are allowed
 * here. Edit and Write pass inside the worktree, outside its .git, and not flagged by the SDK (blockedPath, e.g. a symlink
 * resolving elsewhere; a write under node_modules forks the link into a real directory first, so it is not flagged).
 * Read and Grep may also open a tool result the SDK spilled to a file because it was too large for the context
 * (<projects>/<session>/tool-results/…): that file is this session's own output, and without it the result is lost.
 * Everything else, Glob or Read outside the worktree included, is denied.
 */
export function selfToolPermission(worktree: string, name: string, input: Record<string, unknown>, blockedPath?: string, projects = join(homedir(), ".claude", "projects"), uploads?: string): { behavior: "allow"; updatedInput: Record<string, unknown> } | { behavior: "deny"; message: string } {
  const path = input["file_path"] ?? input["path"];
  const modules = join(worktree, "node_modules");
  const spilled = (name === "Read" || name === "Grep") && typeof path === "string" && isAbsolute(path) && insideDir(projects, path) && relative(projects, resolve(path)).split(sep).includes("tool-results");
  // A file the user attached in the web chat (the message names its path): Read only, so the agent can see what it was sent.
  const attached = name === "Read" && uploads !== undefined && typeof path === "string" && isAbsolute(path) && insideDir(uploads, path);
  const read = spilled || attached || ((name === "Read" || name === "Glob" || name === "Grep") && typeof path === "string" && insideDir(modules, path));
  const write = (name === "Edit" || name === "Write") && blockedPath === undefined && typeof path === "string" && insideDir(worktree, path) && !insideDir(join(worktree, ".git"), path);
  return read || write
    ? { behavior: "allow", updatedInput: input }
    : { behavior: "deny", message: `${name} is allowed only inside ${worktree} (absolute paths, .git excluded)` };
}

/** True when path (absolute, or relative to dir) stays inside dir. */
export function insideDir(dir: string, path: string): boolean {
  const rel = relative(dir, resolve(dir, path));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}
