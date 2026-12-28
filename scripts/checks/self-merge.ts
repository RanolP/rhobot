// Checks: self_deploy beside a version deployed meanwhile. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCommand } from "../../src/supervisor/run.ts";
import { selfCommit } from "../../src/supervisor/self-commit.ts";
import { writeState } from "../../src/supervisor/state.ts";
import { carries, checkOut, putCommit, sourceRepo } from "../check-repo.ts";
import { finish, tmp, together } from "../check-light.ts";

const A = { "a.txt": "one\n" };

let passed = false;
try {
  await together(
    // Diverged: the agent's commit is not on main, and the user deployed their own commit since. self_deploy keeps both.
    async () => {
      const dir = join(tmp, "diverged");
      const wt = join(dir, "wt");
      const one = sourceRepo(wt, A);
      const files = { ...A, "agent.txt": "agent\n" };
      const agent = putCommit(wt, "agent only", files, one);
      checkOut(wt, "work", agent, files);
      const user = putCommit(wt, "user only", { ...A, "user.txt": "user\n" }, one);
      writeState(dir, { good: user });
      await writeFile(join(wt, "agent.txt"), "agent 2\n");
      const both = await selfCommit(runCommand, wt, dir, "agent again");
      assert.deepEqual([user, agent].map((sha) => carries(wt, both.sha, sha)), [true, true]);
      assert.deepEqual(await Promise.all(["user.txt", "agent.txt"].map((file) => readFile(join(wt, file), "utf8"))), ["user\n", "agent 2\n"]);
    },
    // A conflict with the running version leaves markers for the agent; its next call commits the resolution and deploys.
    async () => {
      const dir = join(tmp, "conflict");
      const wt = join(dir, "wt");
      const { user } = putConflict(dir, wt);
      await assert.rejects(selfCommit(runCommand, wt, dir, "conflicting"), /a\.txt/);
      assert.match(await readFile(join(wt, "a.txt"), "utf8"), /<<<<<<<.*>>>>>>>/s);
      // Asked again with the markers still there, it refuses instead of committing them.
      await assert.rejects(selfCommit(runCommand, wt, dir, "too early"), /markers are still in a\.txt/);
      await writeFile(join(wt, "a.txt"), "both sides\n");
      const resolved = await selfCommit(runCommand, wt, dir, "resolved");
      assert.equal(carries(wt, resolved.sha, user), true);
      assert.equal(await readFile(join(wt, "a.txt"), "utf8"), "both sides\n");
    },
    // The same with nothing left to commit: the agent's side is a commit already.
    async () => {
      const dir = join(tmp, "committed");
      const wt = join(dir, "wt");
      const { one } = putConflict(dir, wt);
      const agent = { "a.txt": "agent side\n" };
      checkOut(wt, "work", putCommit(wt, "agent edits a", agent, one), agent);
      await assert.rejects(selfCommit(runCommand, wt, dir, "conflicting again"), /conflicts; nothing was deployed.*a\.txt/s);
    },
  );
  passed = true;
} finally {
  await finish(passed);
}

/** A checkout at wt, on commit one, with an uncommitted edit of a.txt, which the running version (user) edited too. */
function putConflict(dir: string, wt: string): { one: string; user: string } {
  const one = sourceRepo(wt, A);
  const user = putCommit(wt, "user edits a", { "a.txt": "user side\n" }, one);
  writeState(dir, { good: user });
  writeFileSync(join(wt, "a.txt"), "agent side\n");
  return { one, user };
}
