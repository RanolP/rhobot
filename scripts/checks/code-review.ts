// Checks: code-review (review, verify, cleanup and source repos of a code task: its worktrees, against real git). Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CodeTasks, parseVerifyBlock, type CodeDone } from "../../src/code/code-tasks.ts";
import { pnpmVirtualStore } from "../../src/code/task-shell.ts";
import { tmp, until, finish } from "../check-light.ts";
import { bareRepo, cloneRepo, git, gitOnceCloned } from "../check-git.ts";

let passed = false;
try {
  const origin = join(tmp, "origin.git");
  const base = bareRepo(origin, { "README.md": "hi\n" });
  const codeDir = join(tmp, "code");
  const coderOf = (prompts: string[]) => async ({ dir, prompt, readOnly, onSession }: { dir: string; prompt: string; readOnly?: boolean; onSession: (id: string) => void }) => {
    prompts.push(prompt);
    if (readOnly === true) return { ok: true, text: "verdict: ship" };
    onSession("s");
    await writeFile(join(dir, "f1.txt"), "x");
    await git(["add", "."], dir);
    await git(["commit", "-qm", "change 1"], dir);
    return { ok: true, text: "did it" }; // committed by real git: the review and the verify check that commit out
  };
  const clone = async (_repo: string, path: string) => cloneRepo(origin, path, base);

  const reviewAndClean = async (): Promise<void> => {
    const doneCode: CodeDone[] = [];
    const prompts: string[] = [];
    const tasks = new CodeTasks({ dir: codeDir, run: gitOnceCloned, coder: coderOf(prompts), onDone: (_t, d) => doneCode.push(d), clone });
    const started = await tasks.start("t1", { repo: "acme/web", title: "fix", instructions: "fix the header" });
    await until(() => doneCode.length === 1, "the task");
    const workDir = join(codeDir, "work", started.id);
      // Review: read-only, in the task's worktree; reported as code.done with kind review.
      const reviewed = await tasks.review("t1", { id: started.id, focus: "the header" });
      await until(() => doneCode.length === 2, "the review");
      assert.equal(doneCode[1]?.kind, "review");
      assert.equal(doneCode[1]?.id, reviewed.id);
      assert.ok(doneCode[1]?.text.includes("verdict") && doneCode[1].commits.includes("change 1"));
      assert.ok(prompts.at(-1)?.includes("cannot edit") && prompts.at(-1)?.includes("Focus: the header"));
      await assert.rejects(tasks.review("t1", { repo: "acme/web" }), /give id/);
      // Verify: only reproduces the review's findings, in a fresh worktree at the exact commit the review read.
      await assert.rejects(tasks.verify("t1", { id: started.id }), /not a review/);
      const reviewedSha = tasks.get(reviewed.id)?.sha ?? "";
      assert.match(reviewedSha, /^[0-9a-f]{40}$/);
      const verified = await tasks.verify("t1", { id: reviewed.id });
      assert.equal(verified.sha, reviewedSha);
      await until(() => doneCode.length === 3, "the verify");
      assert.equal(doneCode[2]?.kind, "verify");
      assert.deepEqual(doneCode[2]?.verify, { verdict: "unrecorded", reason: "no rhobot-verify block" });
      assert.ok(prompts.at(-1)?.includes("reproduce") && prompts.at(-1)?.includes("verdict: ship") && prompts.at(-1)?.includes(reviewedSha));
      assert.equal((await git(["rev-parse", "HEAD"], join(codeDir, "work", verified.id))).trim(), reviewedSha);
      assert.deepEqual(parseVerifyBlock('x\n```rhobot-verify\n{"results":[{"outcome":"reproduced"},{"outcome":"not_reproduced"}]}\n```'), { reproduced: 1, notReproduced: 1, notAttempted: 0 });
      assert.equal((parseVerifyBlock('```rhobot-verify\n{"results":[{}]}\n```') as { verdict?: string }).verdict, "unrecorded");
      // Cleanup: asked first; a refusal keeps everything, an approval removes the worktree (a shipped task's branch is on origin).
      (tasks.get(started.id) as { pr?: string }).pr = "https://github.com/acme/web/pull/7";
      const cleanupQs: string[] = [];
      const staged = tasks.stageCleanup({}, (q) => { cleanupQs.push(q); return `cq${cleanupQs.length}`; });
      assert.deepEqual(new Set(staged.tasks), new Set([started.id]), "only shipped or old tasks by default");
      assert.deepEqual(await tasks.resolveCleanup("cq1", false), { threadId: "t1", removed: [] });
      assert.ok(existsSync(workDir));
      // pnpm's packages live outside the worktree (the sandbox refuses .vscode writes inside it), with the worktree's node_modules reachable from them, and go away with it.
      const cache = join(codeDir, "cache");
      const store = pnpmVirtualStore(cache, workDir);
      assert.equal(pnpmVirtualStore(cache, workDir), store, "a resumed task keeps its store");
      assert.ok(!store.startsWith(workDir), store);
      await mkdir(join(workDir, "node_modules", "top"), { recursive: true });
      await mkdir(store, { recursive: true });
      assert.ok(existsSync(join(store, "..", "node_modules", "top")), "an undeclared dependency resolves to the worktree's top-level package");
      tasks.stageCleanup({ ids: [started.id, reviewed.id] }, (q) => { cleanupQs.push(q); return `cq${cleanupQs.length}`; });
      assert.deepEqual(await tasks.resolveCleanup("cq2", true), { threadId: "t1", removed: [started.id, reviewed.id] });
      assert.ok(!existsSync(workDir), "worktree removed");
      assert.ok(!existsSync(join(store, "..")), "its pnpm packages removed");
      assert.equal(await tasks.resolveCleanup("cq2", true), undefined, "one answer per request");
      assert.throws(() => tasks.stageCleanup({ ids: ["ct_nope"] }, () => "x"), /no finished code task/);
  };

  const readSources = async (): Promise<void> => {
      const goalDone: CodeDone[] = [];
      const goalPrompts: string[] = [];
      const goalTasks = new CodeTasks({ dir: join(tmp, "code-sources"), run: gitOnceCloned, coder: async ({ prompt }) => { goalPrompts.push(prompt); return { ok: true, text: "read" }; }, onDone: (_t, d) => goalDone.push(d), clone });
      // Sources: another repo the task reads (a migration's origin) is checked out inside the worktree, since the sandbox reads
      // nothing outside it and cannot clone a private repo; it stays out of git status and its path reaches the prompt.
      const migrated = await goalTasks.start("t2", { repo: "acme/web", title: "migrate", instructions: "copy the notes", sources: ["acme/old"] });
      await until(() => goalDone.length === 1, "the task with a source");
      const srcPath = join(tmp, "code-sources", "work", migrated.id, ".rhobot-sources", "acme__old");
      assert.equal(await readFile(join(srcPath, "README.md"), "utf8"), "hi\n", "the source is readable inside the worktree");
      assert.ok(goalPrompts.at(-1)?.includes("Read-only source repositories") && goalPrompts.at(-1)?.includes(srcPath), goalPrompts.at(-1));
      assert.equal(goalDone[0]?.dirty, false, "the source checkout is not an uncommitted change");
      await assert.rejects(goalTasks.start("t2", { repo: "acme/web", title: "x", instructions: "y", sources: ["not a repo"] }), /owner\/name/);
  };

  await Promise.all([reviewAndClean(), readSources()]);
  passed = true;
} finally {
  await finish(passed);
}
