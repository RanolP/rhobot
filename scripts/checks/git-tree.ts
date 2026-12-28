// Checks: git-tree. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { gate as deployGate, publishGood } from "../../src/supervisor/releases.ts";
import { runCommand } from "../../src/supervisor/run.ts";
import { contentOffenders, objectOffenders } from "../../src/supervisor/tree-guard.ts";
import { recordNotice } from "../../src/supervisor/state.ts";
import { putCommit, rev, setRef, sourceRepo } from "../check-repo.ts";
import { tmp, finish, together } from "../check-light.ts";

const MAIN = "refs/heads/main";
/** A clone on main and its origin, both at a first, clean commit. */
function world(name: string) {
  const repo = join(tmp, name);
  return { repo, origin: `${repo}.git`, one: sourceRepo(repo, { "a.txt": "1\n" }) };
}

let passed = false;
try {
  // Regression caught: a candidate tracking node_modules is refused by the gate (2026-12-07: node_modules with a 366 MB
  // binary got committed past .gitignore and the untrack step, and every push after it was refused). The gate's first stage
  // reads the commit's tree, so nothing of the candidate runs; a blob over 50 MB is refused the same way, and publishing
  // never pushes such a commit.
  const treeGuard = async () => {
    const { repo, origin, one } = world("tree-guard");
    // Regression caught: private data in an added line went by too. Written in pieces, so this file does not trip the guard.
    const bad = putCommit(repo, "oops", { "a.txt": "1\n", "leak.txt": `eve${"nt"} ${"0123" + "abcd"}\n`, "web/node_modules/pkg/index.js": "x\n" }, one);
    setRef(repo, MAIN, bad);
    const [refused, published] = await Promise.all([deployGate(runCommand, process.execPath, repo), publishGood(runCommand, repo, bad)]);
    assert.equal(refused.ok ? "passed" : refused.stage, "tree");
    assert.match(refused.ok ? "" : refused.reason, /web\/node_modules\S* \(node_modules is never committed\)\nleak\.txt: conversation event\/thread id/);
    assert.match(published.problems.join("\n"), /not published: .*brings in what may never be committed/);
    assert.deepEqual([rev(origin, MAIN), rev(repo, MAIN)], [one, bad]); // the user's own commit stays; only the push is refused
  };

  // Regression caught: node_modules added in one commit and `git rm --cached` in the next passes a tip-tree check, and the
  // push still carries the blobs (2026-12-07: with a 366 MB blob in history GitHub refuses every push forever). Every object
  // the candidate brings in beyond origin is checked, so the gate refuses the removal commit and nothing is pushed.
  const historyGuard = async () => {
    const { repo, origin, one } = world("history-guard");
    const b = putCommit(repo, "B removes it", { "a.txt": "1\n" }, putCommit(repo, "A adds node_modules", { "a.txt": "1\n", "web/node_modules/p/i.js": "x\n" }, one));
    setRef(repo, "refs/heads/work", b);
    setRef(repo, "HEAD", "refs/heads/work");
    const [refused, published] = await Promise.all([deployGate(runCommand, process.execPath, repo, ["tree"], [one]), publishGood(runCommand, repo, b)]);
    assert.equal(refused.ok ? "passed" : refused.stage, "tree");
    assert.match(refused.ok ? "" : refused.reason, /web\/node_modules \(node_modules is never committed\)/);
    assert.match(refused.ok ? "" : refused.reason, /a removal commit on top is not enough/);
    assert.match(published.problems.join("\n"), /not published: .*a removal commit on top is not enough/);
    assert.deepEqual([rev(origin, MAIN), rev(repo, MAIN)], [one, one]);
  };

  // Rewritten (A and B squashed away), the same work passes, and history origin or the good version already has is not walked
  // again: here that history itself brings node_modules in.
  const rewritten = async () => {
    const { repo, origin, one } = world("rewritten");
    const known = putCommit(repo, "known", { "a.txt": "1\n", "node_modules/x": "x\n" }, one);
    const clean = putCommit(repo, "clean rewrite", { "a.txt": "2\n" }, known);
    setRef(repo, "refs/heads/work", clean);
    setRef(repo, "HEAD", "refs/heads/work");
    assert.deepEqual(await deployGate(runCommand, process.execPath, repo, ["tree"], [known]), { ok: true });
    setRef(repo, "refs/remotes/origin/main", known);
    assert.deepEqual((await publishGood(runCommand, repo, clean)).problems, []);
    assert.deepEqual([rev(origin, MAIN), rev(repo, MAIN)], [clean, clean]);
  };
  await together(treeGuard, historyGuard, rewritten);

  {
    assert.deepEqual(
      objectOffenders(["commit 200 ", "tree 90 ", "blob 52428801 big.bin", "blob 10 small.txt", "tree 40 web/node_modules", "blob 3 web/node_modules/p/i.js", "blob 5 my dir/node_modules"].join("\n")),
      ["big.bin (50.0 MB, over 50 MB)", "web/node_modules (node_modules is never committed)", "my dir/node_modules (node_modules is never committed)"],
    );
    // Code and private data never mix: only the lines a commit adds are read, so a cleanup (removed lines) passes. The
    // fixtures are built from pieces so this file's own added lines do not trip the guard.
    const ms = "ms" + "g", hex = "4300" + "baac";
    const patch = [
      "commit 1", "diff --git a/config/p.md b/config/p.md", "--- a/config/p.md", "+++ b/config/p.md", "@@ -1 +1 @@",
      `-old rule (${ms} ${hex} "quote")`, `+new rule (${ms} 917)`, `+held (${hex} "don't")`, "+works at AcmeCorp", " context " + ms + " 750",
      "diff --git a/data/x.json b/data/x.json", "--- /dev/null", "+++ b/data/x.json", "+{}",
      "diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/a.ts", `+const t = "${"123456789:AA" + "x".repeat(33)}";`,
      "diff --git a/gone.ts b/gone.ts", "--- a/gone.ts", "+++ /dev/null", `-${ms} ${hex}`,
    ].join("\n");
    assert.deepEqual(contentOffenders(patch, ["acmecorp"]), [
      `config/p.md: conversation message id (${ms} 917)`,
      `config/p.md: conversation id with a quote (${hex} ")`,
      "config/p.md: private term (acme…)",
      "data/x.json: runtime data file",
      "src/a.ts: Telegram bot token (1234…)",
    ]);
    assert.deepEqual(contentOffenders("diff --git a/a b/a\n--- a/a\n+++ b/a\n+deploy 0e01e263 and the event loop\n"), []);
    // A commit message is published like code: a private term in it is caught, and the diff after it still reads as code.
    assert.deepEqual(
      contentOffenders(["commit 0123456789abcdef", "Support Acme" + "Corp servers", "", "diff --git a/a b/a", "--- a/a", "+++ b/a", " Acme" + "Corp context", "+fine"].join("\n"), ["acmecorp"]),
      ["commit 0123456 message: private term (acme…)"],
    );
  }

  // Regression caught: a standing publish problem opened one web chat thread per deploy and per core start (2026-12-09
  // review). A topic's kinds are told when they appear or change, and once when they clear.
  {
    const dir = await mkdtemp(join(tmp, "notices-"));
    assert.deepEqual(
      [recordNotice(dir, "publish", ["push"]), recordNotice(dir, "publish", ["push"]), recordNotice(dir, "publish", ["dirty", "push"]), recordNotice(dir, "other", []), recordNotice(dir, "publish", []), recordNotice(dir, "publish", [])],
      ["raise", "quiet", "raise", "quiet", "clear", "quiet"],
    );
  }

  passed = true;
} finally {
  await finish(passed);
}
