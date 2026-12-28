// Checks: code-push (an approved code task goes to GitHub: only the approved commit, against real git). Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { pushTask } from "../../src/code/task-push.ts";
import { runCommand, type Runner } from "../../src/supervisor/releases.ts";
import { tmp, finish } from "../check-light.ts";
import { bareRepo, checkOut, cloneRepo, commitAll, putCommit, rev, setRef } from "../check-git.ts";

let passed = false;
try {
  const origin = join(tmp, "origin.git");
  const files = { "README.md": "hi\n" };
  const base = bareRepo(origin, files);
  const dir = join(tmp, "clone");
  cloneRepo(origin, dir, base);
  const task = { id: "ct_1", repo: "acme/web", base: "main", branch: "rhobot/code/ct_1", dir };
  checkOut(dir, task.branch, base, files);
  let gh: string[][] = [];
  const run: Runner = async (cmd, args, cwd, keep) => {
    if (cmd !== "gh") return runCommand(cmd, args, cwd, keep);
    gh.push(args);
    return { code: 0, output: args[0] === "api" ? "me\n" : "https://github.com/acme/web/pull/7\n" };
  };
  const input = { id: task.id, title: "Fix header", body: "what and why", draft: false };

  // The approval is bound to the commit it counted: a commit added after the question ships nothing.
  const one = commitAll(dir, "change 1", { ...files, "f1.txt": "x" });
  const two = commitAll(dir, "late change", { ...files, "f1.txt": "x", "late.txt": "x" });
  await assert.rejects(pushTask(run, task, { ...input, sha: one }), /new commits since the ship question/);
  assert.deepEqual([gh, rev(origin, `refs/heads/${task.branch}`)], [[], undefined], "nothing pushed, no PR");

  assert.equal(await pushTask(run, task, { ...input, sha: two }), "https://github.com/acme/web/pull/7");
  assert.equal(rev(origin, `refs/heads/${task.branch}`), two, "pushed to origin");
  assert.equal(rev(origin, `${two}^^`), base, "both commits");
  assert.equal(rev(origin, "refs/heads/main"), base, "the base stays");
  assert.deepEqual(gh, [["pr", "create", "--repo", "acme/web", "--head", task.branch, "--base", "main", "--title", "Fix header", "--body", "what and why\n\n---\n_rhobot code task ct_1_"]]);

  // Straight onto the base: a fast-forward only.
  gh = [];
  assert.equal(await pushTask(run, task, { ...input, sha: two, direct: true }), `https://github.com/acme/web/commit/${two}`);
  assert.deepEqual([rev(origin, "refs/heads/main"), gh], [two, []]);
  const moved = putCommit(origin, "base moved", files, two);
  setRef(origin, "refs/heads/main", moved);
  await assert.rejects(pushTask(run, task, { ...input, direct: true }), /origin\/main moved 1 commit\(s\)/);
  assert.equal(rev(origin, "refs/heads/main"), moved);

  // A repo the user cannot push to goes through their fork; any other failure of the push is told as it was.
  const pushes: string[] = [];
  const refused = (why: string): Runner => async (cmd, args, cwd, keep) => {
    if (args[0] !== "push") return run(cmd, args, cwd, keep);
    pushes.push(args.at(-2) ?? "");
    return pushes.length === 1 ? { code: 1, output: why } : { code: 0, output: "" };
  };
  await pushTask(refused("remote: Permission to acme/web.git denied"), task, { ...input, draft: true });
  assert.deepEqual(pushes, ["origin", "https://github.com/me/web.git"]);
  assert.deepEqual(gh.map((a) => a[0]), ["api", "repo", "pr"]);
  assert.ok(gh[2]?.includes(`me:${task.branch}`) && gh[2].includes("--draft"));
  pushes.length = 0;
  await assert.rejects(pushTask(refused("could not resolve host"), task, input), /could not resolve host/);
  assert.equal(gh.length, 3, "no fork for a lost network");
  passed = true;
} finally {
  await finish(passed);
}
