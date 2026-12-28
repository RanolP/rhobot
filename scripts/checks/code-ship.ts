// Checks: code-ship (a code task's commits reported, asked about, pushed and opened as a pull request, against real git). Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { CodeTasks, type CodeDone, type CodeShipped } from "../../src/code/code-tasks.ts";
import type { Runner } from "../../src/supervisor/releases.ts";
import { tmp, until, finish } from "../check-light.ts";
import { bareRepo, cloneRepo, commitAll, gitOnly, putCommit, rev, setRef } from "../check-git.ts";

let passed = false;
try {
  const origin = join(tmp, "origin.git");
  const base = bareRepo(origin, { "README.md": "hi\n" });
  const doneCode: CodeDone[] = [];
  const ghCalls: string[][] = [];
  let fetches = 0;
  const run: Runner = async (cmd, args, cwd, keep) => {
    if (cmd === "gh") { ghCalls.push(args); return { code: 0, output: "https://github.com/acme/web/pull/7\n" }; }
    // The first fetch, of a clone made a moment ago, brings nothing; the follow-up's brings the moved base.
    return args[0] === "fetch" && fetches++ === 0 ? { code: 0, output: "" } : gitOnly(cmd, args, cwd, keep);
  };
  let runs = 0;
  let files: Record<string, string> = { "README.md": "hi\n" };
  const prompts: string[] = [];
  let release: () => void = () => undefined;
  const held = new Promise<void>((r) => { release = r; });
  const tasks = new CodeTasks({
    dir: join(tmp, "code"), run, clone: async (_repo, path) => cloneRepo(origin, path, base), onDone: (_t, d) => doneCode.push(d),
    coder: async ({ dir, prompt, steer, onSession }) => {
      prompts.push(prompt);
      onSession("s");
      const n = ++runs;
      if (n === 1) await held;
      commitAll(dir, `change ${n}`, (files = { ...files, [`f${n}.txt`]: steer() ?? "x" }));
      return { ok: true, text: `did ${n}`, costUsd: 0.5 };
    },
  });
  await assert.rejects(tasks.start("t1", { repo: "bad repo", title: "x", instructions: "y" }), /owner\/name/);
  const started = await tasks.start("t1", { repo: "acme/web", title: "fix", instructions: "fix the header" });
  assert.equal(started.base, "main", "the remote default branch");
  assert.equal(started.branch, `rhobot/code/${started.id}`);
  const workDir = join(tmp, "code", "work", started.id);
  tasks.send(started.id, "also the footer");
  release();
  await until(() => doneCode.length === 1, "the first run");
  const first = doneCode[0];
  assert.ok(first?.commits.includes("change 1") && first.diffstat.includes("f1.txt"), JSON.stringify(first));
  assert.ok(first?.text.includes("did 1") && first.costUsd === 0.5 && first.dirty === false);
  assert.ok((await readFile(join(workDir, "f1.txt"), "utf8")).includes("also the footer"), "steering reached the run");
  // Regression caught: the sandbox cannot fetch a private repo, so a follow-up asking for a rebase saw the base as it was at the start.
  const movedBase = putCommit(origin, "base moved", { "README.md": "hi\n", "moved.md": "moved\n" }, base);
  setRef(origin, "refs/heads/main", movedBase);
  assert.deepEqual(tasks.send(started.id, "now the sidebar"), { id: started.id, delivered: "resumed" });
  await until(() => doneCode.length === 2, "the follow-up");
  assert.equal(rev(workDir, "refs/remotes/origin/main"), movedBase, "a follow-up sees the base as it is now");
  assert.ok(prompts[1]?.includes(`origin/main is at ${movedBase.slice(0, 7)}`) && !prompts[0]?.includes("[origin]"), prompts[1]);
  assert.ok(doneCode[1]?.commits.includes("change 2") && doneCode[1].costUsd === 1);
      // Ship: asked first; a refusal pushes nothing, an approval pushes the branch and opens the PR.
      const questions: string[] = [];
      const ask = (q: string) => { questions.push(q); return `req${questions.length}`; };
      await assert.rejects(tasks.stageShip({ id: "ct_nope", title: "t", body: "b", draft: false }, ask), /no code task/);
      // Regression caught: after a direct push onto the base, the fixes made later in the same task could not be shipped.
      (tasks.get(started.id) as { pr?: string }).pr = "https://github.com/acme/web/commit/abc";
      assert.deepEqual(await tasks.stageShip({ id: started.id, title: "Fix header", body: "what and why", draft: false, direct: true }, ask), { requestId: "req1" });
      assert.ok(questions[0]?.includes("커밋 2개") && questions[0].includes("main에 바로 push할까?"), questions[0]);
      const shipped: [string, CodeShipped][] = [];
      assert.equal(tasks.resolveShip("req1", false, (t, s) => shipped.push([t, s])), "t1");
      assert.equal(tasks.resolveShip("req1", true, (t, s) => shipped.push([t, s])), undefined, "one answer per request");
      assert.equal(ghCalls.length, 0);
      // The approval is bound to the commit it counted: a commit added after the question ships nothing.
      await tasks.stageShip({ id: started.id, title: "Fix header", body: "what and why", draft: true }, ask);
      assert.ok(questions[1]?.includes("커밋 2개") && questions[1].includes("(draft)"), questions[1]);
      const late = commitAll(workDir, "late change", { ...files, "late.txt": "after the question" });
      tasks.resolveShip("req2", true, (t, s) => shipped.push([t, s]));
      await until(() => shipped.length === 1, "the refused ship");
      assert.ok(shipped[0]?.[1].ok === false && /new commits since the ship question/.test(shipped[0][1].error ?? ""), JSON.stringify(shipped[0]));
      assert.equal(ghCalls.length, 0, "no PR for an unapproved commit");
      assert.equal(rev(origin, `refs/heads/${started.branch}`), undefined, "nothing pushed");
      shipped.length = 0;
      await tasks.stageShip({ id: started.id, title: "Fix header", body: "what and why", draft: false }, ask);
      assert.ok(questions[2]?.includes("커밋 3개"), questions[2]);
      tasks.resolveShip("req3", true, (t, s) => shipped.push([t, s]));
      await until(() => shipped.length === 1, "the ship");
      assert.equal(rev(origin, `refs/heads/${started.branch}`), late, "pushed to origin");
      assert.equal(rev(origin, `${late}^^^`), base, "all three commits");
      assert.deepEqual(shipped[0], ["t1", { id: started.id, repo: "acme/web", branch: started.branch, ok: true, url: "https://github.com/acme/web/pull/7" }]);
      assert.ok(ghCalls[0]?.includes("--head") && ghCalls[0].includes("main") && !ghCalls[0].includes("--draft"));
      await assert.rejects(tasks.stageShip({ id: started.id, title: "again", body: "", draft: false }, ask), /already has a pull request/);
  passed = true;
} finally {
  await finish(passed);
}
