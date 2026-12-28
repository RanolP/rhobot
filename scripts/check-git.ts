// Git for check files, run as src runs it. Repositories to run it on are written by check-repo.ts; check-fake-git.ts only answers.
import assert from "node:assert/strict";
import { runCommand, type Runner } from "../src/supervisor/run.ts";

/**
 * runCommand, except that the tree guard is not started: judge says what is wrong with a commit of the repo ("": nothing).
 * For a check of what is done with the verdict; the guard itself runs in checks/git-tree.ts. asked: the commits it was asked about.
 */
export function withGuard(judge: (repo: string, rev: string) => string = () => ""): { run: Runner; asked: string[] } {
  const asked: string[] = [];
  const run: Runner = async (command, args, ...rest) => {
    if (!args[0]?.endsWith("/tree-guard.ts")) return runCommand(command, args, ...rest);
    const [, repo = "", rev = ""] = args;
    asked.push(rev);
    const wrong = judge(repo, rev);
    return { code: wrong === "" ? 0 : 1, output: wrong };
  };
  return { run, asked };
}

/** Runs git as the repository's owner, whatever it answers. */
export const gitAt = (cwd: string, ...args: string[]) => runCommand("git", ["-c", "commit.gpgsign=false", "-c", "user.name=user", "-c", "user.email=user@localhost", ...args], cwd);

/** Runs git and returns its output; a failure fails the check. */
export async function git(args: string[], cwd: string): Promise<string> {
  const r = await runCommand("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], cwd);
  assert.equal(r.code, 0, r.output);
  return r.output;
}
