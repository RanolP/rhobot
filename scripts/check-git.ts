// Git for check files: the real one, run as src runs it, and one that only answers (fakeGit) for a check that is not about git.
// Repositories to run it on are written by check-repo.ts.
import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { runCommand, type Runner } from "../src/supervisor/releases.ts";

export * from "./check-repo.ts";

/** Runs git as the repository's owner, whatever it answers. */
export const gitAt = (cwd: string, ...args: string[]) => runCommand("git", ["-c", "commit.gpgsign=false", "-c", "user.name=user", "-c", "user.email=user@localhost", ...args], cwd);

/** Runs git and returns its output; a failure fails the check. */
export async function git(args: string[], cwd: string): Promise<string> {
  const r = await runCommand("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], cwd);
  assert.equal(r.code, 0, r.output);
  return r.output;
}

/** The sha every rev-parse of fakeGit answers. */
export const FAKE_SHA = "a".repeat(40);

/** Git as a code task sees it in a repo with one commit and one changed file. A worktree is an empty folder. An unknown command throws. */
export const fakeGit: Runner = async (command, all) => {
  const ok = (output = "") => ({ code: 0, output });
  if (command === "/bin/ps") return ok();
  const args = all[0] === "-C" ? all.slice(2) : all;
  const what = `${command} ${args[0]}`;
  if (what === "git worktree") {
    if (args[1] === "add") mkdirSync(args.at(-2) ?? "", { recursive: true });
    if (args[1] === "remove") rmSync(args.at(-1) ?? "", { recursive: true, force: true });
    return ok();
  }
  if (what === "git rev-parse") return ok(args.includes("--git-common-dir") ? "/nowhere/.git\n" : `${FAKE_SHA}\n`);
  if (what === "git symbolic-ref") return ok("origin/main\n");
  if (what === "git log") return ok("abc1234 a change\n");
  if (what === "git diff") return ok(" f.txt | 1 +\n");
  if (what === "git fetch" || what === "git status" || what === "git branch") return ok();
  // No signing, and no file on the base branch.
  if (what === "git config" || what === "git show") return { code: 1, output: "" };
  throw new Error(`fakeGit knows no ${command} ${args.join(" ")}`);
};

/** A clone for fakeGit: only the folder CodeTasks looks for. */
export const fakeClone = async (_repo: string, path: string): Promise<void> => {
  mkdirSync(join(path, ".git"), { recursive: true });
  mkdirSync(dirname(path), { recursive: true });
};
