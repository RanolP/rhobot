// Checks: git. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { publishGood, runCommand } from "../../src/supervisor/releases.ts";
import { tmp, finish } from "../check-light.ts";

let passed = false;
try {
  // Regression caught: the running version and main drift apart unnoticed (2026-12-07: pushes refused for two days, local
  // main left behind whenever the checkout was not on main). Local main follows good whichever branch the checkout has out,
  // a dirty checkout keeps it behind, and a dirty checkout or a refused push comes back as a problem to tell the user.
  {
    const dir = await mkdtemp(join(tmp, "publish-"));
    const repo = join(dir, "repo");
    const origin = join(dir, "origin.git");
    const git = (cwd: string, ...args: string[]) => runCommand("git", ["-c", "commit.gpgsign=false", "-c", "user.name=u", "-c", "user.email=u@l", ...args], cwd);
    const rev = async (ref: string, cwd = repo) => (await git(cwd, "rev-parse", ref)).output.trim();
    await mkdir(repo, { recursive: true });
    await git(dir, "init", "-q", "--bare", "-b", "main", origin);
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "remote", "add", "origin", origin);
    await writeFile(join(repo, "a.txt"), "1\n");
    await git(repo, "add", "-A");
    await git(repo, "commit", "-q", "-m", "one");
    await git(repo, "push", "-q", "origin", "main");
    // The checkout sits on another branch: main moves by update-ref and origin follows.
    await git(repo, "switch", "-q", "-c", "work");
    await writeFile(join(repo, "a.txt"), "2\n");
    await git(repo, "commit", "-q", "-am", "two");
    const two = await rev("HEAD");
    const offMain = await publishGood(runCommand, repo, two);
    assert.deepEqual(offMain.problems, []);
    assert.deepEqual([await rev("refs/heads/main"), await rev("refs/heads/main", origin)], [two, two]);
    // On main and clean: the working tree follows too.
    await writeFile(join(repo, "a.txt"), "3\n");
    await git(repo, "commit", "-q", "-am", "three");
    const three = await rev("HEAD");
    await git(repo, "switch", "-q", "main");
    assert.deepEqual((await publishGood(runCommand, repo, three)).problems, []);
    assert.equal(await readFile(join(repo, "a.txt"), "utf8"), "3\n");
    // On main and dirty: main stays behind and the user hears of it; origin still gets good.
    await git(repo, "switch", "-q", "work");
    await writeFile(join(repo, "a.txt"), "4\n");
    await git(repo, "commit", "-q", "-am", "four");
    const four = await rev("HEAD");
    await git(repo, "switch", "-q", "main");
    await writeFile(join(repo, "a.txt"), "dirty\n");
    const dirty = await publishGood(runCommand, repo, four);
    assert.equal(dirty.problems.length, 1);
    assert.match(dirty.problems[0] ?? "", /uncommitted changes/);
    assert.deepEqual([await rev("refs/heads/main"), await rev("refs/heads/main", origin)], [three, four]);
    // A refused push (origin moved elsewhere) is a problem too, never a force.
    await git(repo, "checkout", "-q", "--", "a.txt");
    await git(repo, "push", "-q", "--force", "origin", `${three}:refs/heads/main`);
    const other = (await git(repo, "commit-tree", `${three}^{tree}`, "-p", three, "-m", "elsewhere")).output.trim();
    await git(repo, "push", "-q", "origin", `${other}:refs/heads/main`);
    const refused = await publishGood(runCommand, repo, four);
    assert.ok(refused.problems.some((p) => /push of .* refused/.test(p)), JSON.stringify(refused));
    assert.equal(await rev("refs/heads/main", origin), other);
    assert.equal(await rev("refs/heads/main"), four);
    // Mid-rebase on main (worktree list shows it detached): main is not moved under it, so `git rebase --continue` still
    // lands, and the user hears why main is behind.
    await git(repo, "push", "-q", "--force", "origin", `${four}:refs/heads/main`);
    await writeFile(join(repo, "b.txt"), "1\n");
    await git(repo, "add", "-A");
    await git(repo, "commit", "-q", "-m", "five");
    const five = await rev("HEAD");
    const good = (await git(repo, "commit-tree", `${five}^{tree}`, "-p", five, "-m", "good")).output.trim();
    await runCommand("git", ["-c", "core.editor=true", "-c", "sequence.editor=sed -i.bak s/^pick/edit/", "rebase", "-q", "-i", "HEAD~1"], repo);
    const rebasing = await publishGood(runCommand, repo, good);
    assert.deepEqual(rebasing.kinds, ["main-not-moved"], JSON.stringify(rebasing));
    assert.equal(await rev("refs/heads/main"), five);
    await writeFile(join(repo, "b.txt"), "2\n");
    await git(repo, "commit", "-q", "-a", "--amend", "-m", "five amended");
    assert.equal((await git(repo, "rebase", "--continue")).code, 0);
    assert.equal(await readFile(join(repo, "b.txt"), "utf8"), "2\n");
    assert.equal(await rev("refs/heads/main"), await rev("HEAD"));
    // push: false (the supervisor's way since the repo is to go public): audited and local main moved, origin untouched.
    await git(repo, "push", "-q", "--force", "origin", `${await rev("HEAD")}:refs/heads/main`);
    const before = await rev("refs/heads/main", origin);
    await writeFile(join(repo, "c.txt"), "1\n");
    await git(repo, "add", "-A");
    await git(repo, "commit", "-q", "-m", "six");
    const six = await rev("HEAD");
    const held = await publishGood(runCommand, repo, six, process.execPath, { push: false });
    assert.deepEqual(held.problems, [], JSON.stringify(held));
    assert.ok(held.notes.some((n) => /manual push/.test(n)), JSON.stringify(held));
    assert.deepEqual([await rev("refs/heads/main"), await rev("refs/heads/main", origin)], [six, before]);
  }

  passed = true;
} finally {
  await finish(passed);
}
