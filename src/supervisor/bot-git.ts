// Git as the self_deploy files run it: as rhobot, and throwing when it fails.
import type { Runner } from "./run.ts";

/** Bot commits are unsigned and authored by rhobot, so they never need the user's signing key. */
export const BOT = ["-c", "commit.gpgsign=false", "-c", "user.name=rhobot", "-c", "user.email=rhobot@localhost"];

/** A git command that has to succeed: its output, trimmed. */
export const must = async (run: Runner, args: string[], cwd: string): Promise<string> => {
  const r = await run("git", args, cwd);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")} exited ${r.code}: ${r.output.slice(-2000)}`);
  return r.output.trim();
};

/** True when commit a is b or one of b's ancestors (b carries a's change). */
export async function isAncestor(run: Runner, worktree: string, a: string, b: string): Promise<boolean> {
  return (await run("git", ["merge-base", "--is-ancestor", a, b], worktree)).code === 0;
}
