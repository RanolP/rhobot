import { spawn } from "node:child_process";
import { onPath } from "../config/on-path.ts";
import { treeCheck } from "../supervisor/releases.ts";
import type { Runner } from "../supervisor/run.ts";
import type { GraphCommit } from "./git-graph.ts";

/**
 * The git side of the Status page's Deploy card (2026-12-09: the reset history had to be force-pushed from a terminal, since nothing in rhobot
 * could). The supervisor audits every good version and moves local main to it but does not push (publishGood with push:
 * false); this card is how origin main moves: what each side has that the other lacks, each commit's diff to review, and
 * a push from the panel behind the same audit.
 */

export type GitCommit = { sha: string; subject: string; author: string; at: string };
/** ahead: main has commits origin lacks; behind: the other way; diverged: both, so only a force push makes origin main. */
export type GitRelation = "same" | "ahead" | "behind" | "diverged";
export type GitStatus = {
  main?: string;
  origin?: string;
  relation?: GitRelation;
  ahead: number;
  behind: number;
  /** origin/main..main, newest first (capped). */
  mainOnly: GitCommit[];
  /** main..origin/main, newest first (capped); what a force push would drop from origin. */
  originOnly: GitCommit[];
  /** The newest commits reachable from main, origin/main and the marks, children first: what the graph draws. */
  graph: GraphCommit[];
  /** The output of the `git fetch origin` this status ran after, when it failed; the refs shown are then the last fetched. */
  fetchError?: string;
  error?: string;
  /**
   * Whether pushing main now is safe, so the user judges the push without reading the commit log: what origin would lose
   * (dropped: its commits a force push removes), the tree guard's verdict on what main brings in (only when a node to run
   * it was given), and the size of the change origin main would take (origin..main).
   */
  safety?: { dropped: number; guard?: { ok: true } | { ok: false; reason: string }; files: number; insertions: number; deletions: number };
};

const MAX_COMMITS = 100;
const GRAPH_COMMITS = 40;
/** A commit's diff past this many bytes is cut, and the reply says so. */
export const MAX_DIFF_BYTES = 256 * 1024;
/** No terminal under launchd: a credential prompt must fail at once instead of hanging (as publishGood does). */
const BATCH_SSH = ["-c", "core.sshCommand=ssh -o BatchMode=yes"];
const SHA = /^[0-9a-f]{40}$/;

export function relationOf(ahead: number, behind: number): GitRelation {
  return ahead === 0 ? (behind === 0 ? "same" : "behind") : behind === 0 ? "ahead" : "diverged";
}

async function commits(run: Runner, repo: string, range: string): Promise<GitCommit[]> {
  const r = await run("git", ["-C", repo, "log", `--max-count=${MAX_COMMITS}`, "--format=%H%x1f%s%x1f%an%x1f%aI", range], repo);
  if (r.code !== 0) return [];
  return r.output.split("\n").filter((l) => l.includes("\x1f")).map((l) => {
    const [sha = "", subject = "", author = "", at = ""] = l.split("\x1f");
    return { sha, subject, author, at };
  });
}

/**
 * Fetches origin (fetch: false skips it), then compares local main with origin/main; with node, also runs the tree guard a
 * push would. marks: commits the graph must reach besides the two mains (deploys waiting); one this repo lacks is left out.
 */
export async function gitStatus(run: Runner, repo: string, options: { fetch?: boolean; node?: string; marks?: readonly string[] } = {}): Promise<GitStatus> {
  const status: GitStatus = { ahead: 0, behind: 0, mainOnly: [], originOnly: [], graph: [] };
  if (options.fetch !== false) {
    const fetched = await run("git", ["-C", repo, ...BATCH_SSH, "fetch", "--quiet", "origin"], repo);
    if (fetched.code !== 0) status.fetchError = fetched.output.trim().slice(-2000) || `git fetch exited ${fetched.code}`;
  }
  const rev = async (ref: string) => {
    const r = await run("git", ["-C", repo, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`], repo);
    return r.code === 0 ? r.output.trim() : undefined;
  };
  // What does not wait for another's answer runs beside it.
  const [main, origin, ...marks] = await Promise.all(["refs/heads/main", "refs/remotes/origin/main", ...(options.marks ?? []).filter((sha) => SHA.test(sha))].map(rev));
  if (main !== undefined) status.main = main;
  if (origin !== undefined) status.origin = origin;
  const tips = [...new Set([main, origin, ...marks].filter((sha) => sha !== undefined))];
  const both = main !== undefined && origin !== undefined;
  const [log, counts] = await Promise.all([
    tips.length > 0 ? run("git", ["-C", repo, "log", "--date-order", `--max-count=${GRAPH_COMMITS}`, "--format=%H%x1f%P%x1f%s%x1f%an%x1f%aI", ...tips, "--"], repo) : undefined,
    both ? run("git", ["-C", repo, "rev-list", "--left-right", "--count", `${main}...${origin}`], repo) : undefined,
  ]);
  if (log?.code === 0) {
    status.graph = log.output.split("\n").filter((l) => l.includes("\x1f")).map((l) => {
      const [sha = "", parents = "", subject = "", author = "", at = ""] = l.split("\x1f");
      return { sha, parents: parents.split(" ").filter(Boolean), subject, author, at };
    });
  }
  if (!both || counts === undefined) {
    status.error = main === undefined ? "no local main" : "no origin/main (fetch origin first)";
    return status;
  }
  const [ahead = 0, behind = 0] = counts.output.trim().split(/\s+/).map(Number);
  status.ahead = ahead;
  status.behind = behind;
  status.relation = relationOf(ahead, behind);
  if (ahead > 0 || behind > 0) {
    const [mainOnly, originOnly, stat, guard] = await Promise.all([
      ahead > 0 ? commits(run, repo, `${origin}..${main}`) : [],
      behind > 0 ? commits(run, repo, `${main}..${origin}`) : [],
      run("git", ["-C", repo, "diff", "--shortstat", origin, main], repo),
      options.node === undefined ? undefined : treeCheck(run, options.node, repo, main),
    ]);
    Object.assign(status, { mainOnly, originOnly });
    const n = (re: RegExp) => Number(re.exec(stat.output)?.[1] ?? 0);
    status.safety = { dropped: behind, ...(guard === undefined ? {} : { guard }), files: n(/(\d+) files? changed/), insertions: n(/(\d+) insertions?/), deletions: n(/(\d+) deletions?/) };
  }
  return status;
}

/** `git show --stat --patch` of one commit, cut at MAX_DIFF_BYTES (git is stopped there, so a huge commit costs little). */
export function gitShow(repo: string, sha: string, max = MAX_DIFF_BYTES): Promise<{ ok: boolean; text: string; truncated: boolean }> {
  if (!/^[0-9a-f]{7,40}$/.test(sha)) return Promise.resolve({ ok: false, text: `not a commit sha: ${sha}`, truncated: false });
  return new Promise((resolve) => {
    const child = spawn(onPath("git"),["-C", repo, "show", "--stat", "--patch", "--format=fuller", "--no-color", sha, "--"], { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let size = 0;
    let truncated = false;
    let err = "";
    child.stdout.on("data", (chunk: Buffer) => {
      if (truncated) return;
      chunks.push(chunk);
      size += chunk.length;
      if (size > max) {
        truncated = true;
        child.kill();
      }
    });
    child.stderr.on("data", (chunk: Buffer) => (err = (err + chunk.toString()).slice(-2000)));
    child.on("error", (error) => resolve({ ok: false, text: error.message, truncated: false }));
    child.on("close", (code) => {
      const text = Buffer.concat(chunks).subarray(0, max).toString("utf8");
      if (!truncated && code !== 0) return resolve({ ok: false, text: err.trim() || `git show exited ${code}`, truncated: false });
      resolve({ ok: true, text, truncated });
    });
  });
}

/**
 * Pushes local main to origin main. Plain: a fast-forward only (git refuses anything else). force: only with lease, the
 * origin sha the page showed, as `--force-with-lease=main:<lease>`, so an origin that moved since the user looked is refused
 * instead of overwritten. Either way the tree guard (treeCheck: node_modules, blobs over 50 MB, private data) must pass first.
 * The command's output comes back in both cases.
 */
export async function gitPush(run: Runner, node: string, repo: string, request: { force?: boolean; lease?: string; main?: string }): Promise<{ ok: boolean; output: string }> {
  const main = await run("git", ["-C", repo, "rev-parse", "--verify", "--quiet", "refs/heads/main^{commit}"], repo);
  if (main.code !== 0) return { ok: false, output: "no local main" };
  const sha = main.output.trim();
  // The page pushes what it showed: a main that moved since is pushed only after the user has looked again.
  if (request.main !== undefined && request.main !== sha) return { ok: false, output: `local main moved since the page loaded (${request.main.slice(0, 8)} → ${sha.slice(0, 8)}); reload and look again` };
  if (request.force === true && (request.lease === undefined || !SHA.test(request.lease))) return { ok: false, output: "a force push needs the full origin sha the page showed (lease)" };
  const tree = await treeCheck(run, node, repo, sha);
  if (!tree.ok) return { ok: false, output: `refused by the tree guard: ${tree.reason}` };
  const args = request.force === true
    ? ["-C", repo, ...BATCH_SSH, "push", "--porcelain", `--force-with-lease=main:${request.lease}`, "origin", `${sha}:refs/heads/main`]
    : ["-C", repo, ...BATCH_SSH, "push", "--porcelain", "origin", `${sha}:refs/heads/main`];
  const pushed = await run("git", args, repo);
  const command = `git ${args.slice(2 + BATCH_SSH.length).join(" ")}`;
  return { ok: pushed.code === 0, output: `$ ${command}\n${pushed.output.trim() || `(exit ${pushed.code})`}` };
}
