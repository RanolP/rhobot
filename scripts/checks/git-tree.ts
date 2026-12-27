// Checks: git-tree. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gate as deployGate, publishGood, runCommand } from "../../src/supervisor/releases.ts";
import { contentOffenders, objectOffenders } from "../../src/supervisor/tree-guard.ts";
import { recordNotice } from "../../src/supervisor/state.ts";
import { tmp, finish } from "../check-light.ts";

let passed = false;
try {
  // Regression caught: a candidate tracking node_modules is refused by the gate (2026-12-07: node_modules with a 366 MB
  // binary got committed past .gitignore and the untrack step, and every push after it was refused). The gate's first stage
  // reads the commit's tree, so nothing of the candidate runs; a blob over 50 MB is refused the same way, and publishing
  // never pushes such a commit.
  {
    const dir = await mkdtemp(join(tmp, "tree-guard-"));
    const repo = join(dir, "repo");
    const origin = join(dir, "origin.git");
    const git = (cwd: string, ...args: string[]) => runCommand("git", ["-c", "commit.gpgsign=false", "-c", "user.name=u", "-c", "user.email=u@l", ...args], cwd);
    await mkdir(join(repo, "web", "node_modules", "pkg"), { recursive: true });
    await git(dir, "init", "-q", "--bare", "-b", "main", origin);
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "remote", "add", "origin", origin);
    await writeFile(join(repo, ".gitignore"), "node_modules\n");
    await writeFile(join(repo, "a.txt"), "1\n");
    await git(repo, "add", "-A");
    await git(repo, "commit", "-q", "-m", "clean");
    const clean = (await git(repo, "rev-parse", "HEAD")).output.trim();
    assert.deepEqual(await deployGate(runCommand, process.execPath, repo, ["tree"]), { ok: true });
    await writeFile(join(repo, "web", "node_modules", "pkg", "index.js"), "x\n");
    await git(repo, "add", "-f", "web/node_modules/pkg/index.js");
    await git(repo, "commit", "-q", "-m", "oops");
    const bad = (await git(repo, "rev-parse", "HEAD")).output.trim();
    const refused = await deployGate(runCommand, process.execPath, repo);
    assert.equal(refused.ok ? "passed" : refused.stage, "tree");
    assert.match(refused.ok ? "" : refused.reason, /web\/node_modules\S* \(node_modules is never committed\)/);
    const published = await publishGood(runCommand, repo, bad);
    assert.match(published.problems.join("\n"), /not published: .*brings in what may never be committed/);
    assert.equal((await git(origin, "rev-parse", "--verify", "--quiet", "refs/heads/main")).code === 0 ? "pushed" : "not pushed", "not pushed");
    assert.equal((await git(repo, "rev-parse", "refs/heads/main")).output.trim(), bad); // the user's own commit stays; only the push is refused
    assert.notEqual(clean, bad);
  }

  // Regression caught: node_modules added in one commit and `git rm --cached` in the next passes a tip-tree check, and the
  // push still carries the blobs (2026-12-07: with a 366 MB blob in history GitHub refuses every push forever). Every object
  // the candidate brings in beyond origin is checked, so the gate refuses the removal commit and nothing is pushed.
  {
    const dir = await mkdtemp(join(tmp, "history-guard-"));
    const repo = join(dir, "repo");
    const origin = join(dir, "origin.git");
    const git = (cwd: string, ...args: string[]) => runCommand("git", ["-c", "commit.gpgsign=false", "-c", "user.name=u", "-c", "user.email=u@l", ...args], cwd);
    await mkdir(join(repo, "web", "node_modules", "p"), { recursive: true });
    await git(dir, "init", "-q", "--bare", "-b", "main", origin);
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "remote", "add", "origin", origin);
    await writeFile(join(repo, "a.txt"), "1\n");
    await git(repo, "add", "-A");
    await git(repo, "commit", "-q", "-m", "one");
    const one = (await git(repo, "rev-parse", "HEAD")).output.trim();
    await git(repo, "switch", "-q", "-c", "work");
    await writeFile(join(repo, "web", "node_modules", "p", "i.js"), "x\n");
    await git(repo, "add", "-f", "web");
    await git(repo, "commit", "-q", "-m", "A adds node_modules");
    await git(repo, "rm", "-r", "-q", "--cached", "web/node_modules");
    await git(repo, "commit", "-q", "-m", "B removes it");
    const b = (await git(repo, "rev-parse", "HEAD")).output.trim();
    assert.equal((await git(repo, "ls-tree", "-r", "--name-only", b)).output.trim(), "a.txt"); // B's own tree is clean
    const refused = await deployGate(runCommand, process.execPath, repo, ["tree"], [one]);
    assert.equal(refused.ok ? "passed" : refused.stage, "tree");
    assert.match(refused.ok ? "" : refused.reason, /web\/node_modules \(node_modules is never committed\)/);
    assert.match(refused.ok ? "" : refused.reason, /a removal commit on top is not enough/);
    const published = await publishGood(runCommand, repo, b);
    assert.match(published.problems.join("\n"), /not published: .*a removal commit on top is not enough/);
    assert.equal((await git(origin, "rev-parse", "--verify", "--quiet", "refs/heads/main")).code === 0 ? "pushed" : "not pushed", "not pushed");
    assert.equal((await git(repo, "rev-parse", "refs/heads/main")).output.trim(), one);
    // Rewritten (A and B squashed away), the same work passes, and history origin already has is not walked again.
    await git(repo, "reset", "-q", "--soft", one);
    await writeFile(join(repo, "a.txt"), "2\n");
    await git(repo, "commit", "-q", "-am", "clean rewrite");
    assert.deepEqual(await deployGate(runCommand, process.execPath, repo, ["tree"], [one]), { ok: true });
    assert.deepEqual((await publishGood(runCommand, repo, (await git(repo, "rev-parse", "HEAD")).output.trim())).problems, []);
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
