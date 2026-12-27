// Checks: git-push. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gitPush, gitShow, gitStatus } from "../../src/panel/git.ts";
import { layoutGraph, stackTags } from "../../src/panel/git-graph.ts";
import { runCommand } from "../../src/supervisor/releases.ts";
import { tmp, finish } from "../check-light.ts";

let passed = false;
try {
  // Regression caught: the panel's force push overwrote an origin that moved after the page was drawn (2026-12-09: the reset
  // history had to be force-pushed from a terminal; the panel's force push must carry the origin sha the page showed as its
  // lease). Ahead and diverged are told apart, a plain push of diverged history is refused, a stale lease is refused and
  // leaves origin as it was, and only the lease of the origin now in place goes through.
  {
    const dir = await mkdtemp(join(tmp, "panel-git-"));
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
    await writeFile(join(repo, "a.txt"), "2\n");
    await git(repo, "commit", "-q", "-am", "two");
    const ahead = await gitStatus(runCommand, repo);
    assert.deepEqual([ahead.relation, ahead.ahead, ahead.behind, ahead.mainOnly.map((c) => c.subject)], ["ahead", 1, 0, ["two"]], JSON.stringify(ahead));
    // The card's safety summary: the push's verdict without reading commits (guard run, nothing dropped, size of the change).
    const judged = await gitStatus(runCommand, repo, { fetch: false, node: process.execPath });
    assert.deepEqual(judged.safety, { dropped: 0, guard: { ok: true }, files: 1, insertions: 1, deletions: 1 }, JSON.stringify(judged.safety));
    const shown = await gitShow(repo, ahead.mainOnly[0]?.sha ?? "");
    assert.ok(shown.ok && /^-1$/m.test(shown.text) && /^\+2$/m.test(shown.text) && !shown.truncated, shown.text);
    assert.equal((await gitShow(repo, ahead.mainOnly[0]?.sha ?? "", 10)).truncated, true);
    assert.equal((await gitPush(runCommand, process.execPath, repo, { main: ahead.main })).ok, true);
    assert.equal(await rev("refs/heads/main", origin), await rev("refs/heads/main"));
    // Diverged: origin got a commit main lacks, main one origin lacks.
    const two = await rev("HEAD");
    const elsewhere = (await git(repo, "commit-tree", `${two}^{tree}`, "-p", two, "-m", "elsewhere")).output.trim();
    await git(repo, "push", "-q", "origin", `${elsewhere}:refs/heads/main`);
    await writeFile(join(repo, "a.txt"), "3\n");
    await git(repo, "commit", "-q", "-am", "three");
    const three = await rev("HEAD");
    const diverged = await gitStatus(runCommand, repo);
    assert.deepEqual([diverged.relation, diverged.ahead, diverged.behind, diverged.originOnly.map((c) => c.subject), diverged.origin], ["diverged", 1, 1, ["elsewhere"], elsewhere], JSON.stringify(diverged));
    assert.equal(diverged.safety?.dropped, 1, JSON.stringify(diverged.safety));
    // The graph reaches a waiting deploy on neither main; a sha this repo lacks costs nothing.
    const waiting = (await git(repo, "commit-tree", `${three}^{tree}`, "-p", three, "-m", "waiting")).output.trim();
    const marked = await gitStatus(runCommand, repo, { fetch: false, marks: [waiting, "0".repeat(40)] });
    assert.deepEqual(marked.graph.map((c) => c.subject).sort(), ["elsewhere", "one", "three", "two", "waiting"]);
    assert.deepEqual(marked.graph.find((c) => c.sha === waiting)?.parents, [three]);
    const plain = await gitPush(runCommand, process.execPath, repo, { main: three });
    assert.equal(plain.ok, false, plain.output);
    assert.match(plain.output, /rejected|non-fast-forward/);
    // origin moves after the page showed `elsewhere`: the force push with that lease is refused and origin keeps its commit.
    const later = (await git(repo, "commit-tree", `${elsewhere}^{tree}`, "-p", elsewhere, "-m", "later")).output.trim();
    await git(repo, "push", "-q", "origin", `${later}:refs/heads/main`);
    const stale = await gitPush(runCommand, process.execPath, repo, { force: true, lease: diverged.origin, main: three });
    assert.equal(stale.ok, false, stale.output);
    assert.match(stale.output, /--force-with-lease=main:/);
    assert.equal(await rev("refs/heads/main", origin), later);
    assert.equal((await gitPush(runCommand, process.execPath, repo, { force: true, main: three })).ok, false);
    assert.equal((await gitPush(runCommand, process.execPath, repo, { force: true, lease: later, main: two })).ok, false);
    const forced = await gitPush(runCommand, process.execPath, repo, { force: true, lease: (await gitStatus(runCommand, repo)).origin, main: three });
    assert.equal(forced.ok, true, forced.output);
    assert.equal(await rev("refs/heads/main", origin), three);
    assert.equal((await gitStatus(runCommand, repo)).relation, "same");
  }

  // The graph's layout: main stays on the top lane though a waiting commit is newer, a merged side branch gets its own lane
  // and joins again, a parent older than the window is an open end, and tags that would cover each other stack.
  {
    const c = (sha: string, ...parents: string[]) => ({ sha, parents, subject: sha, author: "u", at: "" });
    const g = layoutGraph([c("wait", "merge"), c("merge", "a", "side"), c("side", "base"), c("a", "base"), c("base", "old")], "merge");
    assert.deepEqual(g.nodes.map((n) => [n.commit.sha, n.col, n.lane]), [["wait", 4, 1], ["merge", 3, 0], ["side", 2, 1], ["a", 1, 0], ["base", 0, 0]]);
    assert.deepEqual(g.edges.find((e) => e.from === 3 && e.to === 2), { from: 3, to: 2, fromLane: 0, toLane: 1, via: 1 });
    assert.deepEqual(g.edges.filter((e) => e.to === undefined).map((e) => e.from), [0]);
    assert.equal(g.lanes, 2);
    assert.deepEqual(stackTags([{ x: 0, width: 50 }, { x: 0, width: 50 }, { x: 52, width: 50 }, { x: 200, width: 50 }]).map((t) => t.level), [0, 1, 2, 0]);
  }

  passed = true;
} finally {
  await finish(passed);
}
