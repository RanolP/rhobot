// Git that only answers, for a check that is not about git; the real one: check-git.ts.
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Runner } from "../src/supervisor/run.ts";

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
