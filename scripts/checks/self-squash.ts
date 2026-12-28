// Checks: a self_deploy after a refused one. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCommand } from "../../src/supervisor/run.ts";
import { selfCommit, selfCommitClean } from "../../src/supervisor/self-commit.ts";
import { writeState } from "../../src/supervisor/state.ts";
import { checkOut, putCommit, rev, sourceRepo } from "../check-repo.ts";
import { gitAt as git, withGuard } from "../check-git.ts";
import { finish, tmp, together } from "../check-light.ts";

const A = { "a.txt": "one\n" };
/** A checkout at the good version, or with last, a commit on top of it, checked out. */
function world(name: string, last?: { message: string; files: Record<string, string> }) {
  const data = join(tmp, name);
  const wt = join(data, "wt");
  const good = sourceRepo(wt, A);
  writeState(data, { good });
  const tip = last === undefined ? good : putCommit(wt, last.message, { ...A, ...last.files }, good);
  if (last !== undefined) checkOut(wt, "work", tip, { ...A, ...last.files });
  return { data, wt, good, tip, write: (file: string, text: string) => writeFile(join(wt, file), text) };
}

let passed = false;
try {
  await together(
    // Regression caught: a deploy the gate refused left its commit in the branch, and no later self_deploy could drop it
    // (the agent cannot rewrite git). With nothing waiting, the next self_deploy squashes the undeployed history onto good.
    async () => {
      const { data, wt, good, write } = world("retry", { message: "refused try", files: { "leak.txt": "private\n" } });
      await write("leak.txt", "clean\n");
      const retried = await selfCommit(runCommand, wt, data, "clean retry", { squash: true });
      assert.equal(retried.committed, true);
      assert.deepEqual([rev(wt, "HEAD"), rev(wt, "HEAD^")], [retried.sha, good]);
      assert.equal((await git(wt, "show", "HEAD:leak.txt")).output, "clean\n");
      assert.equal(await readFile(join(wt, "leak.txt"), "utf8"), "clean\n");
    },
    // A retry with no new edit still drops the refused commit; with nothing past good, nothing is committed.
    async () => {
      const { data, wt, good, tip } = world("as-is", { message: "refused again", files: { "leak2.txt": "x\n" } });
      const same = await selfCommit(runCommand, wt, data, "retry as is", { squash: true });
      assert.notEqual(same.sha, tip);
      assert.equal(rev(wt, `${same.sha}^`), good);
    },
    async () => {
      const { data, wt, good } = world("nothing");
      assert.deepEqual(await selfCommit(runCommand, wt, data, "nothing", { squash: true }), { sha: good, committed: false });
    },
    // Regression caught: the gate's guard ran only after the approval, so a conversation id in a check file cost the user a
    // second one. It refuses before asking, and takes back only its own commit: the layer waiting below stays as it was.
    async () => {
      const { data, wt, tip, write } = world("leaks", { message: "layer below", files: { "layer.txt": "fine\n" } });
      await write("leak.txt", "private\n");
      const { run } = withGuard(() => (readFileSync(join(wt, "leak.txt"), "utf8") === "private\n" ? "leak.txt: private" : ""));
      await assert.rejects(selfCommitClean(run, process.execPath, wt, data, "leaks"), /nobody was asked[\s\S]*leak\.txt: private/);
      assert.deepEqual([rev(wt, "HEAD"), (await git(wt, "status", "--porcelain")).output.trim()], [tip, "?? leak.txt"]);
      await write("leak.txt", "cleaned\n");
      const above = await selfCommitClean(run, process.execPath, wt, data, "leaks no more");
      assert.equal(rev(wt, `${above.sha}^`), tip);
    },
  );
  passed = true;
} finally {
  await finish(passed);
}
