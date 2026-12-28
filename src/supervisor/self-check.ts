import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gate, TS_BUILD_INFO } from "./releases.ts";
import type { Runner } from "./run.ts";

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
