import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BOT, must } from "./bot-git.ts";
import { treeCheck, TS_BUILD_INFO } from "./releases.ts";
import type { Runner } from "./run.ts";
import { readState } from "./state.ts";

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
  const [staged, merging] = await Promise.all([
    run("git", ["diff", "--cached", "--quiet"], worktree),
    run("git", ["rev-parse", "-q", "--verify", "MERGE_HEAD"], worktree), // there: a conflict resolved since the last call
  ]);
  const committed = staged.code === 1 || merging.code === 0;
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
    const [head = "", at] = (await must(run, ["rev-parse", "HEAD", good], worktree)).split("\n");
    if (opts.squash !== true || head === at) return { sha: head, committed };
    await must(run, ["reset", "-q", "--soft", good], worktree);
    await must(run, [...BOT, "commit", "-q", "--allow-empty", "-m", message], worktree);
    return { sha: await must(run, ["rev-parse", "HEAD"], worktree), committed: true };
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
