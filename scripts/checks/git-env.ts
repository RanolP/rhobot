// Checks: git-env. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { unquoteGitPaths } from "../../src/config/paths.ts";
import { withUnquotedGitPaths } from "../../src/git-env.ts";
import { runCommand } from "../../src/supervisor/releases.ts";
import { tmp, finish } from "../check-light.ts";

let passed = false;
try {
  // Regression caught: a code_ship approval listed Korean file names as octal escapes ("eden\354\227\220-13454.md"),
  // because git quotes non-ASCII paths by default. Every git child of rhobot shows them as written.
  unquoteGitPaths();
  {
    const repo = await mkdtemp(join(tmp, "quotepath-"));
    const git = (...args: string[]) => runCommand("git", ["-c", "commit.gpgsign=false", "-c", "user.name=u", "-c", "user.email=u@l", ...args], repo);
    await git("init", "-q", "-b", "main");
    await writeFile(join(repo, "a.txt"), "1\n");
    await git("add", "-A");
    await git("commit", "-q", "-m", "one");
    await writeFile(join(repo, "아티스트.md"), "1\n");
    await git("add", "-A");
    await git("commit", "-q", "-m", "two");
    const stat = (await git("diff", "--stat", "HEAD^", "HEAD")).output;
    assert.match(stat, /아티스트\.md/);
    assert.doesNotMatch(stat, /\\3\d\d/);
    assert.match((await git("diff", "--name-only", "HEAD^", "HEAD")).output, /^아티스트\.md$/m);
  }
  // Entries already in the environment config stay, and a second call adds nothing.
  {
    const env: NodeJS.ProcessEnv = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "*" };
    withUnquotedGitPaths(env);
    withUnquotedGitPaths(env);
    assert.deepEqual(env, { GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "*", GIT_CONFIG_KEY_1: "core.quotepath", GIT_CONFIG_VALUE_1: "false" });
  }
  passed = true;
} finally {
  await finish(passed);
}
