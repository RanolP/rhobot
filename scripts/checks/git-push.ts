// Checks: git-push. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { gitPush, gitShow, gitStatus } from "../../src/panel/git.ts";
import { layoutGraph, stackTags } from "../../src/panel/git-graph.ts";
import { withGuard } from "../check-git.ts";
import { putCommit, rev, setRef, sourceRepo } from "../check-repo.ts";
import { tmp, finish, together } from "../check-light.ts";

const MAIN = "refs/heads/main";
const { run, asked } = withGuard((_repo, sha) => (sha === leaking ? "a.txt: private" : ""));
let leaking = "";
let passed = false;
try {
  // Regression caught: the panel's force push overwrote an origin that moved after the page was drawn (2026-12-09: the reset
  // history had to be force-pushed from a terminal; the panel's force push must carry the origin sha the page showed as its
  // lease). Ahead and diverged are told apart, a plain push of diverged history is refused, a stale lease is refused and
  // leaves origin as it was, and only the lease of the origin now in place goes through.
  await together(
    // Ahead: main has a commit origin lacks.
    async () => {
      const repo = join(tmp, "ahead");
      const origin = `${repo}.git`;
      const one = sourceRepo(repo, { "a.txt": "1\n" });
      const two = putCommit(repo, "two", { "a.txt": "2\n" }, one);
      setRef(repo, MAIN, two);
      // The card's safety summary: the push's verdict without reading commits (guard run, nothing dropped, size of the change).
      const [ahead, shown, cut] = await Promise.all([gitStatus(run, repo, { node: process.execPath }), gitShow(repo, two), gitShow(repo, two, 10)]);
      assert.deepEqual([ahead.relation, ahead.ahead, ahead.behind, ahead.mainOnly.map((c) => [c.sha, c.subject])], ["ahead", 1, 0, [[two, "two"]]], JSON.stringify(ahead));
      assert.deepEqual(ahead.safety, { dropped: 0, guard: { ok: true }, files: 1, insertions: 1, deletions: 1 }, JSON.stringify(ahead.safety));
      assert.ok(shown.ok && /^-1$/m.test(shown.text) && /^\+2$/m.test(shown.text) && !shown.truncated, shown.text);
      assert.equal(cut.truncated, true);
      // What the tree guard refuses is not pushed.
      leaking = two;
      const refused = await gitPush(run, process.execPath, repo, { main: two });
      leaking = "";
      assert.match(refused.output, /refused by the tree guard:.*a\.txt: private/s);
      assert.deepEqual([refused.ok, rev(origin, MAIN), asked.filter((sha) => sha === two).length], [false, one, 2]);
      assert.equal((await gitPush(run, process.execPath, repo, { main: ahead.main })).ok, true);
      assert.equal(rev(origin, MAIN), two);
      assert.equal((await gitStatus(run, repo)).relation, "same");
    },
    // Diverged: origin got a commit main lacks, main one origin lacks.
    async () => {
      const repo = join(tmp, "diverged");
      const origin = `${repo}.git`;
      const one = sourceRepo(repo, { "a.txt": "1\n" });
      const two = putCommit(repo, "two", { "a.txt": "2\n" }, one);
      const three = putCommit(repo, "three", { "a.txt": "3\n" }, two);
      setRef(repo, MAIN, three);
      const elsewhere = putCommit(origin, "elsewhere", { "a.txt": "2\n" }, putCommit(origin, "two", { "a.txt": "2\n" }, one));
      setRef(origin, MAIN, elsewhere);
      // The graph reaches a waiting deploy on neither main; a sha this repo lacks costs nothing.
      const waiting = putCommit(repo, "waiting", { "a.txt": "3\n" }, three);
      const diverged = await gitStatus(run, repo, { marks: [waiting, "0".repeat(40)] });
      assert.deepEqual([diverged.relation, diverged.ahead, diverged.behind, diverged.originOnly.map((c) => c.subject), diverged.origin], ["diverged", 1, 1, ["elsewhere"], elsewhere], JSON.stringify(diverged));
      assert.equal(diverged.safety?.dropped, 1, JSON.stringify(diverged.safety));
      assert.deepEqual(diverged.graph.map((c) => c.subject).sort(), ["elsewhere", "init", "three", "two", "waiting"]);
      assert.deepEqual(diverged.graph.find((c) => c.sha === waiting)?.parents, [three]);
      const push = (request: Parameters<typeof gitPush>[3]) => gitPush(run, process.execPath, repo, request);
      // origin moves after the page showed `elsewhere`: the force push with that lease is refused and origin keeps its commit.
      const later = putCommit(origin, "later", { "a.txt": "2\n" }, elsewhere);
      setRef(origin, MAIN, later);
      const [plain, stale, unleased, moved] = await Promise.all([push({ main: three }), push({ force: true, lease: elsewhere, main: three }), push({ force: true, main: three }), push({ force: true, lease: later, main: two })]);
      assert.equal(plain.ok, false, plain.output);
      assert.match(plain.output, /rejected|non-fast-forward/);
      assert.equal(stale.ok, false, stale.output);
      assert.match(stale.output, /--force-with-lease=main:/);
      assert.deepEqual([unleased.ok, moved.ok, rev(origin, MAIN)], [false, false, later]);
      const forced = await push({ force: true, lease: (await gitStatus(run, repo)).origin, main: three });
      assert.equal(forced.ok, true, forced.output);
      assert.equal(rev(origin, MAIN), three);
    },
  );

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
