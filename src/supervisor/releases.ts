import { spawn } from "node:child_process";
import { copyFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export type RunResult = { code: number | null; output: string };
/**
 * Runs a command to completion; output is stdout and stderr interleaved, its last `keep` characters (default 20,000: enough
 * for a log tail). Pass more when the output is read from its start, like a diff: the cut takes the front and leaves no mark.
 */
export type Runner = (command: string, args: string[], cwd: string, keep?: number) => Promise<RunResult>;
/** `keep` for a diff that a reader judges as a whole. */
export const WHOLE_DIFF = 2_000_000;

export const runCommand: Runner = (command, args, cwd, keep = 20_000) =>
  new Promise((resolve) => {
    const child = spawn(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const add = (chunk: Buffer) => (output = (output + chunk.toString()).slice(-keep));
    child.stdout.on("data", add);
    child.stderr.on("data", add);
    child.on("error", (error) => resolve({ code: null, output: `${output}${error.message}` }));
    child.on("close", (code) => resolve({ code, output }));
  });

export const releaseDir = (dataDir: string, sha: string) => join(dataDir, "releases", sha);
export const releaseLog = (dataDir: string, sha: string) => join(dataDir, "releases", `${sha}.log`);

const failure = (what: string, r: RunResult) => `${what} exited ${r.code}: ${r.output.slice(-2000)}`;

/** A git worktree of sha with its dependencies installed, resolving pnpm-lock.yaml when only package.json changed; a half-made one is removed so the next try starts clean. */
export async function prepareRelease(run: Runner, repo: string, dataDir: string, sha: string): Promise<{ ok: true; dir: string } | { ok: false; reason: string }> {
  const dir = releaseDir(dataDir, sha);
  if (existsSync(join(dir, "node_modules"))) return { ok: true, dir };
  if (existsSync(dir)) await run("git", ["-C", repo, "worktree", "remove", "--force", dir], repo);
  const add = await run("git", ["-C", repo, "worktree", "add", "--detach", dir, sha], repo);
  if (add.code !== 0) return { ok: false, reason: failure(`git worktree add ${sha}`, add) };
  const install = await run("pnpm", ["install", "--no-frozen-lockfile"], dir);
  if (install.code !== 0) {
    await run("git", ["-C", repo, "worktree", "remove", "--force", dir], repo);
    return { ok: false, reason: failure("pnpm install --no-frozen-lockfile", install) };
  }
  return { ok: true, dir };
}

/** The supervisor's own tree guard (tree-guard.ts next to this file): the candidate's copy is never the one that runs. */
const TREE_GUARD = fileURLToPath(new URL("./tree-guard.ts", import.meta.url));

/**
 * Refuses a commit that brings in node_modules or a blob over 50 MB anywhere in its history beyond origin and the known-good
 * revs (tree-guard.ts), with the offending paths.
 */
export async function treeCheck(run: Runner, node: string, repo: string, rev: string, known: readonly string[] = []): Promise<{ ok: true } | { ok: false; reason: string }> {
  const r = await run(node, [TREE_GUARD, repo, rev, ...known], repo);
  if (r.code === 0) return { ok: true };
  if (r.code === 1) return { ok: false, reason: `${refusal(rev)}\n${r.output.trim().slice(0, 1800)}` };
  return { ok: false, reason: failure(`tree guard on ${rev}`, r) };
}

const refusal = (rev: string) =>
  `${rev} brings in what may never be committed, in its own tree or in a commit before it: rewrite the commits that added it (git reset, git commit --amend, or a rebase that drops it) and keep it ignored; a removal commit on top is not enough, since the history still carries the files and GitHub refuses it. A self-deploying thread with no layer waiting only edits it out and calls self_deploy again: its undeployed history is squashed into one fresh commit on the running version`;

/**
 * tsc's incremental state, at the root of a checkout (gitignored). Its paths are relative to the checkout, so a copy from the
 * running release lets a new release re-check only the files that changed instead of the whole tree.
 */
export const TS_BUILD_INFO = ".tsbuildinfo";

/** Seeds dir with from's incremental typecheck state when dir has none; a missing or unreadable one only means a full check. */
export function seedBuildInfo(from: string, dir: string): void {
  const source = join(from, TS_BUILD_INFO);
  const target = join(dir, TS_BUILD_INFO);
  if (!existsSync(source) || existsSync(target)) return;
  try {
    copyFileSync(source, target);
  } catch {
    // a full typecheck is the fallback
  }
}

/**
 * The candidate's history beyond origin and known (the good version) must be clean of node_modules and huge files (checked
 * first), then it must type-check, pass the check script, and wire up in --probe mode; stops at the first failure.
 * timings, when given, gets each stage's wall time in ms.
 */
export async function gate(run: Runner, node: string, dir: string, stages?: readonly string[], known: readonly string[] = [], timings?: Record<string, number>): Promise<{ ok: true } | { ok: false; stage: string; reason: string }> {
  const steps: [string, string, string[]][] = [
    ["tree", node, [TREE_GUARD, dir, "HEAD", ...known]],
    ["typecheck", join(dir, "node_modules", ".bin", "tsc"), ["--noEmit", "-p", ".", "--incremental", "--tsBuildInfoFile", TS_BUILD_INFO]],
    // Against the running good version only the check files the change can reach run (scripts/check-runner.ts).
    ["check", node, ["scripts/check.ts", ...(known[0] === undefined ? [] : ["--since", known[0]])]],
    ["probe", node, ["src/main.ts", "--probe"]],
  ];
  const runStep = async ([stage, command, args]: [string, string, string[]]) => {
    const started = Date.now();
    const result = await run(command, args, dir);
    if (timings !== undefined) timings[stage] = Date.now() - started;
    return { stage, command, args, result };
  };
  const gateStarted = Date.now();
  const chosen = steps.filter(([stage]) => stages === undefined || stages.includes(stage));
  // The tree guard runs alone first: nothing of the candidate runs before its history is known clean.
  const treeStep = chosen.find(([stage]) => stage === "tree");
  if (treeStep !== undefined) {
    const { result } = await runStep(treeStep);
    if (result.code === 1) return { ok: false, stage: "tree", reason: `${refusal("HEAD")}\n${result.output.trim().slice(0, 1800)}` };
    if (result.code !== 0) return { ok: false, stage: "tree", reason: failure(`tree (${[treeStep[1], ...treeStep[2]].join(" ")})`, result) };
  }
  // typecheck, check and probe read the release and write only their own temp state, so they run side by side: the gate
  // takes the slowest stage's time instead of the sum. A failure reports the first failing stage in gate order.
  const results = await Promise.all(chosen.filter(([stage]) => stage !== "tree").map(runStep));
  if (timings !== undefined) timings.gate = Date.now() - gateStarted; // wall time of the whole gate, the stages overlapping
  for (const { stage, command, args, result } of results) {
    if (result.code !== 0) return { ok: false, stage, reason: failure(`${stage} (${[command, ...args].join(" ")})`, result) };
  }
  return { ok: true };
}

/** Keeps the newest `max` release dirs plus every sha in keep. */
export async function pruneReleases(run: Runner, repo: string, dataDir: string, keep: Set<string>, max = 5): Promise<void> {
  const root = join(dataDir, "releases");
  if (!existsSync(root)) return;
  const dirs = readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => ({ sha: d.name, mtime: statSync(join(root, d.name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  for (const d of dirs.slice(max)) if (!keep.has(d.sha)) await run("git", ["-C", repo, "worktree", "remove", "--force", join(root, d.sha)], repo);
}

/**
 * What publishing a good version to git did: problems are what the user must hear about (a deploy.failed outcome), notes are
 * logged only. kinds names each problem without its sha, so a problem that persists across versions is told only once.
 */
export type PublishResult = { problems: string[]; kinds: string[]; notes: string[] };

/**
 * Makes git say what runs (2026-12-09: the running version and main had drifted apart for two days, every push refused and
 * the launcher back on stale repo code, all of it only log lines). Local refs/heads/main moves to good as a fast-forward
 * whichever branch the checkout has out: by `git fetch . <sha>:refs/heads/main`, which git refuses for a non-fast-forward
 * and for a branch that a worktree has checked out or is rebasing or bisecting (an `update-ref` there broke
 * `git rebase --continue`), and else by `merge --ff-only` in the clean worktree that has main checked out. Then good is
 * pushed to origin main, never forced. Anything else is a problem; nothing is ever forced or reset.
 * push: false stops after the audit (the tree guard) and local main: origin is left to the user's own push from the panel's
 * Git card, which runs the same audit again.
 */
export async function publishGood(run: Runner, repo: string, sha: string, node = process.execPath, options: { push?: boolean } = {}): Promise<PublishResult> {
  const problems: string[] = [];
  const kinds: string[] = [];
  const notes: string[] = [];
  const problem = (kind: string, text: string) => (kinds.push(kind), problems.push(text));
  // Never pushed nor made main: history that brings in node_modules or a huge blob (GitHub refuses it, and it poisons main).
  const tree = await treeCheck(run, node, repo, sha);
  if (!tree.ok) return { problems: [`not published: ${tree.reason}`], kinds: ["history"], notes };
  const git = (...args: string[]) => run("git", ["-C", repo, ...args], repo);
  const old = await git("rev-parse", "--verify", "--quiet", "refs/heads/main^{commit}");
  if (old.code === 0 && old.output.trim() === sha) notes.push(`local main already at ${sha}`);
  else {
    const fetched = await git("fetch", "--quiet", ".", `${sha}:refs/heads/main`);
    if (fetched.code === 0) notes.push(`local main moved to ${sha}`);
    else {
      // Refused: main is checked out somewhere (or mid-rebase/bisect), or good is not a fast-forward of it. A worktree
      // that has main checked out and is clean takes the fast-forward itself, so its files follow the ref.
      const list = await git("worktree", "list", "--porcelain");
      const holder = list.output.split("\n\n").map((block) => block.split("\n")).find((lines) => lines.includes("branch refs/heads/main"))?.find((line) => line.startsWith("worktree "))?.slice("worktree ".length);
      if (holder === undefined) {
        problem("main-not-moved", `local main not moved to the running version ${sha.slice(0, 8)} (not a fast-forward, or a rebase or bisect is running on it): ${fetched.output.trim().slice(0, 500)}; merge or rebase main by hand`);
      } else {
        const status = await run("git", ["-C", holder, "status", "--porcelain", "--untracked-files=no"], holder);
        if (status.code !== 0 || status.output.trim() !== "") {
          problem("dirty", `local main left behind the running version ${sha.slice(0, 8)}: the checkout ${holder} has main checked out with uncommitted changes; commit or stash them, then fast-forward main`);
        } else {
          const ff = await run("git", ["-C", holder, "merge", "--ff-only", "--quiet", sha], holder);
          if (ff.code === 0) notes.push(`local main fast-forwarded to ${sha} in ${holder}`);
          else problem("main-not-moved", `local main not fast-forwarded to ${sha.slice(0, 8)} in ${holder}: ${ff.output.trim().slice(0, 500)}`);
        }
      }
    }
  }
  if (options.push === false) {
    notes.push(`audited ${sha}; origin main waits for a manual push from the panel`);
    return { problems, kinds, notes };
  }
  // No terminal under launchd: a credential prompt must fail at once instead of hanging.
  const pushed = await git("-c", "core.sshCommand=ssh -o BatchMode=yes", "push", "--quiet", "origin", `${sha}:refs/heads/main`);
  if (pushed.code === 0) notes.push(`pushed ${sha} to origin main`);
  else problem("push", `push of ${sha.slice(0, 8)} to origin main refused: ${pushed.output.trim().slice(0, 1000)}`);
  return { problems, kinds, notes };
}
