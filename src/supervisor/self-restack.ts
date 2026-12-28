import { BOT, isAncestor, must } from "./bot-git.ts";
import type { Runner } from "./run.ts";

/** A discarded deploy leaves nothing behind: the thread's worktree and branch go back to the running good version. */
export async function selfDiscard(run: Runner, worktree: string, good: string): Promise<void> {
  await must(run, ["reset", "-q", "--hard", good], worktree);
  await must(run, ["clean", "-q", "-fd"], worktree);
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
