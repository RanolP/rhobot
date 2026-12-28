// Git for check files, run as src runs it. Repositories to run it on are written by check-repo.ts; check-fake-git.ts only answers.
import assert from "node:assert/strict";
import { runCommand } from "../src/supervisor/run.ts";

/** Runs git as the repository's owner, whatever it answers. */
export const gitAt = (cwd: string, ...args: string[]) => runCommand("git", ["-c", "commit.gpgsign=false", "-c", "user.name=user", "-c", "user.email=user@localhost", ...args], cwd);

/** Runs git and returns its output; a failure fails the check. */
export async function git(args: string[], cwd: string): Promise<string> {
  const r = await runCommand("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], cwd);
  assert.equal(r.code, 0, r.output);
  return r.output;
}
