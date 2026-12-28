// Checks: what publishing a good version does to git. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { publishGood } from "../../src/supervisor/releases.ts";
import { runCommand } from "../../src/supervisor/run.ts";
import { checkOut, putCommit, rev, setRef, sourceRepo } from "../check-repo.ts";
import { gitAt as git } from "../check-git.ts";
import { tmp, finish, together } from "../check-light.ts";

const MAIN = "refs/heads/main";
/** A clone on main, clean, and its origin, both at a first commit. */
function world(name: string) {
  const repo = join(tmp, name);
  const one = sourceRepo(repo, { "a.txt": "1\n" });
  return { repo, origin: `${repo}.git`, one, a: () => readFile(join(repo, "a.txt"), "utf8"), mains: () => [rev(repo, MAIN), rev(`${repo}.git`, MAIN)] };
}

let passed = false;
try {
  // Regression caught: the running version and main drift apart unnoticed (2026-12-07: pushes refused for two days, local
  // main left behind whenever the checkout was not on main). Local main follows good whichever branch the checkout has out,
  // a dirty checkout keeps it behind, and a dirty checkout or a refused push comes back as a problem to tell the user.
  await together(
    // The checkout sits on another branch: main moves by itself and origin follows.
    async () => {
      const { repo, one, mains } = world("off-main");
      const two = putCommit(repo, "two", { "a.txt": "2\n" }, one);
      checkOut(repo, "work", two, { "a.txt": "2\n" });
      assert.deepEqual((await publishGood(runCommand, repo, two)).problems, []);
      assert.deepEqual(mains(), [two, two]);
    },
    // On main and clean: the working tree follows too.
    async () => {
      const { repo, one, mains, a } = world("clean");
      const two = putCommit(repo, "two", { "a.txt": "2\n" }, one);
      assert.deepEqual((await publishGood(runCommand, repo, two)).problems, []);
      assert.deepEqual(mains(), [two, two]);
      assert.equal(await a(), "2\n");
    },
    // On main and dirty: main stays behind and the user hears of it; origin still gets good.
    async () => {
      const { repo, one, mains, a } = world("dirty");
      const two = putCommit(repo, "two", { "a.txt": "2\n" }, one);
      await writeFile(join(repo, "a.txt"), "dirty\n");
      const dirty = await publishGood(runCommand, repo, two);
      assert.equal(dirty.problems.length, 1);
      assert.match(dirty.problems[0] ?? "", /uncommitted changes/);
      assert.deepEqual(mains(), [one, two]);
      assert.equal(await a(), "dirty\n");
    },
    // A refused push (origin moved elsewhere) is a problem too, never a force.
    async () => {
      const { repo, origin, one, mains } = world("refused");
      const other = putCommit(origin, "elsewhere", { "a.txt": "1\n" }, one);
      setRef(origin, MAIN, other);
      const two = putCommit(repo, "two", { "a.txt": "2\n" }, one);
      const refused = await publishGood(runCommand, repo, two);
      assert.ok(refused.problems.some((p) => /push of .* refused/.test(p)), JSON.stringify(refused));
      assert.deepEqual(mains(), [two, other]);
    },
    // Mid-rebase on main (worktree list shows it detached): main is not moved under it, so `git rebase --continue` still
    // lands, and the user hears why main is behind.
    async () => {
      const { repo, one } = world("rebasing");
      const two = putCommit(repo, "two", { "a.txt": "1\n", "b.txt": "1\n" }, one);
      checkOut(repo, "main", two, { "a.txt": "1\n", "b.txt": "1\n" });
      const good = putCommit(repo, "good", { "a.txt": "1\n", "b.txt": "1\n" }, two);
      await git(repo, "-c", "core.editor=true", "-c", "sequence.editor=sed -i.bak s/^pick/edit/", "rebase", "-q", "-i", "HEAD~1");
      const rebasing = await publishGood(runCommand, repo, good);
      assert.deepEqual(rebasing.kinds, ["main-not-moved"], JSON.stringify(rebasing));
      assert.equal(rev(repo, MAIN), two);
      await writeFile(join(repo, "b.txt"), "2\n");
      await git(repo, "commit", "-q", "-a", "--amend", "-m", "two amended");
      const continued = await git(repo, "rebase", "--continue");
      assert.equal(continued.code, 0, continued.output);
      assert.equal(await readFile(join(repo, "b.txt"), "utf8"), "2\n");
      assert.notEqual(rev(repo, MAIN), two);
      assert.equal(rev(repo, MAIN), rev(repo, "HEAD"));
    },
    // push: false (the supervisor's way since the repo is to go public): audited and local main moved, origin untouched.
    async () => {
      const { repo, one, mains } = world("held");
      const two = putCommit(repo, "two", { "a.txt": "2\n" }, one);
      const held = await publishGood(runCommand, repo, two, process.execPath, { push: false });
      assert.deepEqual(held.problems, [], JSON.stringify(held));
      assert.ok(held.notes.some((n) => /manual push/.test(n)), JSON.stringify(held));
      assert.deepEqual(mains(), [two, one]);
    },
  );
  passed = true;
} finally {
  await finish(passed);
}
