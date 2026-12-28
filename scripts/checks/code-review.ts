// Checks: code-review (review, verify, cleanup and source repos of a code task: which worktrees it makes and removes). Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { CodeTasks, parseVerifyBlock, type CodeDone } from "../../src/code/code-tasks.ts";
import { pnpmVirtualStore } from "../../src/code/task-shell.ts";
import type { Runner } from "../../src/supervisor/releases.ts";
import { tmp, until, finish } from "../check-light.ts";
import { fakeClone, fakeGit } from "../check-git.ts";

let passed = false;
try {
  const codeDir = join(tmp, "code");
  let head = "b".repeat(40);
  const worktrees: string[][] = [];
  const run: Runner = async (cmd, args, cwd, keep) => {
    if (args.includes("worktree") && args.includes("add")) worktrees.push(args);
    if (args.join(" ") === "rev-parse HEAD") return { code: 0, output: `${head}\n` };
    if (args.includes("--git-common-dir")) return { code: 0, output: `${join(tmp, "git-dir")}\n` };
    return fakeGit(cmd, args, cwd, keep);
  };
  const coderOf = (prompts: string[]) => async ({ prompt, readOnly, onSession }: { prompt: string; readOnly?: boolean; onSession: (id: string) => void }) => {
    prompts.push(prompt);
    if (readOnly === true) return { ok: true, text: "verdict: ship" };
    onSession("s");
    return { ok: true, text: "did it" };
  };

  const reviewAndClean = async (): Promise<void> => {
    const doneCode: CodeDone[] = [];
    const prompts: string[] = [];
    const tasks = new CodeTasks({ dir: codeDir, run, coder: coderOf(prompts), onDone: (_t, d) => doneCode.push(d), clone: fakeClone });
    const started = await tasks.start("t1", { repo: "acme/web", title: "fix", instructions: "fix the header" });
    await until(() => doneCode.length === 1, "the task");
    const workDir = join(codeDir, "work", started.id);
      // Review: read-only, in the task's worktree; reported as code.done with kind review.
      const reviewed = await tasks.review("t1", { id: started.id, focus: "the header" });
      await until(() => doneCode.length === 2, "the review");
      assert.equal(doneCode[1]?.kind, "review");
      assert.equal(doneCode[1]?.id, reviewed.id);
      assert.ok(doneCode[1]?.text.includes("verdict") && doneCode[1].commits.includes("a change"));
      assert.ok(prompts.at(-1)?.includes("cannot edit") && prompts.at(-1)?.includes("Focus: the header"));
      await assert.rejects(tasks.review("t1", { repo: "acme/web" }), /give id/);
      // Verify: only reproduces the review's findings, in a fresh worktree at the exact commit the review read.
      await assert.rejects(tasks.verify("t1", { id: started.id }), /not a review/);
      const reviewedSha = tasks.get(reviewed.id)?.sha ?? "";
      assert.equal(reviewedSha, head);
      head = "c".repeat(40); // a commit after the review
      const verified = await tasks.verify("t1", { id: reviewed.id });
      assert.equal(verified.sha, reviewedSha);
      await until(() => doneCode.length === 3, "the verify");
      assert.equal(doneCode[2]?.kind, "verify");
      assert.deepEqual(doneCode[2]?.verify, { verdict: "unrecorded", reason: "no rhobot-verify block" });
      assert.ok(prompts.at(-1)?.includes("reproduce") && prompts.at(-1)?.includes("verdict: ship") && prompts.at(-1)?.includes(reviewedSha));
      assert.deepEqual(worktrees.at(-1)?.slice(-3), ["--detach", join(codeDir, "work", verified.id), reviewedSha]);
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
      const goalTasks = new CodeTasks({ dir: join(tmp, "code-sources"), run, coder: async ({ prompt }) => { goalPrompts.push(prompt); return { ok: true, text: "read" }; }, onDone: (_t, d) => goalDone.push(d), clone: fakeClone });
      // Sources: another repo the task reads (a migration's origin) is checked out inside the worktree, since the sandbox reads
      // nothing outside it and cannot clone a private repo; its path reaches the prompt (task-git: it stays out of git status).
      const migrated = await goalTasks.start("t2", { repo: "acme/web", title: "migrate", instructions: "copy the notes", sources: ["acme/old"] });
      await until(() => goalDone.length === 1, "the task with a source");
      const srcPath = join(tmp, "code-sources", "work", migrated.id, ".rhobot-sources", "acme__old");
      assert.ok(existsSync(srcPath), "the source is inside the worktree");
      assert.ok(goalPrompts.at(-1)?.includes("Read-only source repositories") && goalPrompts.at(-1)?.includes(srcPath), goalPrompts.at(-1));
      await assert.rejects(goalTasks.start("t2", { repo: "acme/web", title: "x", instructions: "y", sources: ["not a repo"] }), /owner\/name/);
  };

  await reviewAndClean();
  await readSources();
  passed = true;
} finally {
  await finish(passed);
}
