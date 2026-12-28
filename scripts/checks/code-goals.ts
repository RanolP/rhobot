// Checks: code-goals (how a code task's runs follow each other and end: goal rounds, follow-ups, limits, late steering). Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { CodeTasks, parseVerdict, type CodeDone } from "../../src/code/code-tasks.ts";
import { tmp, finish } from "../check-light.ts";
import { fakeClone, fakeGit } from "../check-fake-git.ts";

let passed = false;
try {
      // Goal loop: a judge finds the goal unmet once, so the session goes on by itself; met, code.done says so with the rounds.
      const judged: string[] = [];
      const judgedWorktrees: (string | undefined)[] = [];
      const goalDone: CodeDone[] = [];
      const goalPrompts: string[] = [];
      const goalNetworks: (string[] | undefined)[] = [];
      const goalTasks = new CodeTasks({
        dir: join(tmp, "code-goal"), run: fakeGit, clone: fakeClone,
        coder: async ({ prompt, onSession, network }) => { goalPrompts.push(prompt); goalNetworks.push(network); onSession("g1"); return { ok: true, text: `round ${goalPrompts.length}` }; },
        judge: async (goal, report, worktree) => { judged.push(`${goal}|${report}`); judgedWorktrees.push(worktree); return report === "round 1" ? { met: false, reason: "tests not run" } : { met: true, reason: "tests pass" }; },
        network: (repo) => (repo === "acme/web" ? ["npm.acme.dev"] : []),
        onDone: (_t, d) => goalDone.push(d),
      });
      await goalTasks.start("t2", { repo: "acme/web", title: "g", instructions: "do it", goal: "pnpm test passes" });
      for (let i = 0; i < 3000 && goalDone.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
      assert.equal(goalPrompts.length, 2);
      assert.ok(goalPrompts[0]?.includes("Done when: pnpm test passes") && goalPrompts[1]?.includes("tests not run"));
      assert.deepEqual(goalDone[0]?.goal, { met: true, reason: "tests pass", rounds: 1 });
      assert.deepEqual(judged, ["pnpm test passes|round 1", "pnpm test passes|round 2"]);
      // The judge checks the report against the worktree (commits, diff), not the report alone; the continuation audits, it does not narrow the goal.
      assert.ok(judgedWorktrees.every((w) => w === "commits:\nabc1234 a change\ndiffstat:\nf.txt | 1 +\nuncommitted:\n(clean)"), String(judgedWorktrees[0]));
      assert.ok(/only authority/.test(goalPrompts[1] ?? "") && /narrower/.test(goalPrompts[1] ?? "") && /requirement/.test(goalPrompts[1] ?? ""), goalPrompts[1]);
      assert.deepEqual(goalNetworks, [["npm.acme.dev"], ["npm.acme.dev"]], "the repo's extra domains reach every run");
      // A follow-up after the goal was met is judged on what it asks: judged on the whole goal again, a direct answer counts as unmet and is replaced by a copy of the first report.
      const followDone: CodeDone[] = [];
      const followGoals: string[] = [];
      let followRuns = 0;
      const followTasks = new CodeTasks({
        dir: join(tmp, "code-follow"), run: fakeGit, clone: fakeClone,
        coder: async ({ onSession }) => { followRuns++; onSession("f1"); return { ok: true, text: followRuns === 1 ? "counts: 3" : "the path is /x" }; },
        judge: async (goal, report) => { followGoals.push(goal); return { met: goal === "report has counts" ? report.includes("counts") : report.includes("path"), reason: "r" }; },
        onDone: (_t, d) => followDone.push(d),
      });
      const followed = await followTasks.start("t4", { repo: "acme/web", title: "f", instructions: "count", goal: "report has counts" });
      for (let i = 0; i < 3000 && followDone.length < 1; i++) await new Promise((r) => setTimeout(r, 5));
      followTasks.send(followed.id, "which path was it?");
      for (let i = 0; i < 3000 && followDone.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
      assert.equal(followRuns, 2, "the answer is not sent back for the old goal");
      assert.equal(followDone[1]?.text, "the path is /x");
      assert.ok(followGoals[1]?.includes("which path was it?") && followGoals[1].includes("report has counts"), followGoals[1]);
      // Unrelated tasks never wait for each other: a new one starts however many already run.
      let finishAll: () => void = () => undefined;
      const held = new Promise<void>((r) => { finishAll = r; });
      const manyDone: CodeDone[] = [];
      const manyTasks = new CodeTasks({
        dir: join(tmp, "code-many"), run: fakeGit, clone: fakeClone,
        coder: async ({ onSession }) => { onSession("m1"); await held; return { ok: true, text: "done" }; },
        onDone: (_t, d) => manyDone.push(d),
      });
      for (const title of ["a", "b", "c", "d"]) await manyTasks.start("t5", { repo: "acme/web", title, instructions: "do it" });
      assert.equal(manyTasks.list("t5").filter((t) => t.state === "running").length, 4);
      finishAll();
      for (let i = 0; i < 3000 && manyDone.length < 4; i++) await new Promise((r) => setTimeout(r, 5));
      assert.equal(manyDone.length, 4);
      // A cut report says it is cut, and a stopped run says who stopped it: the time limit or code_stop.
      const endDone: CodeDone[] = [];
      const endTasks = (timeoutMs?: number) => new CodeTasks({
        dir: join(tmp, `code-end-${timeoutMs ?? "long"}`), run: fakeGit, clone: fakeClone,
        coder: ({ onSession, signal, prompt }) => { onSession("e1"); return prompt.includes("write a lot") ? Promise.resolve({ ok: true, text: "x".repeat(20_010) }) : new Promise((_, reject) => { if (signal.aborted) reject(new Error("aborted")); signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }); }); },
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        onDone: (_t, d) => endDone.push(d),
      });
      const ended = async (n: number) => { for (let i = 0; i < 3000 && endDone.length < n; i++) await new Promise((r) => setTimeout(r, 5)); return endDone[n - 1]; };
      const endLong = endTasks();
      await endLong.start("t6", { repo: "acme/web", title: "long", instructions: "write a lot" });
      assert.ok((await ended(1))?.text.endsWith("x\n[cut here: 10 more chars]"), endDone[0]?.text.slice(-60));
      const halted = await endLong.start("t6", { repo: "acme/web", title: "halt", instructions: "hang" });
      endLong.stop(halted.id);
      assert.match((await ended(2))?.text ?? "", /^stopped by code_stop/);
      await endTasks(50).start("t6", { repo: "acme/web", title: "slow", instructions: "hang" });
      assert.match((await ended(3))?.text ?? "", /^stopped at the time limit/);
      // Blocked: the run ends asking a human; no more goal rounds, state blocked, code.done says so.
      const blockedDone: CodeDone[] = [];
      let blockedRuns = 0;
      const blockedTasks = new CodeTasks({
        dir: join(tmp, "code-blocked"), run: fakeGit, clone: fakeClone,
        coder: async ({ onSession }) => { blockedRuns++; onSession("b1"); return { ok: true, text: "which API key should I use?" }; },
        judge: async () => ({ met: false, blocked: true, reason: "needs the API key" }),
        onDone: (_t, d) => blockedDone.push(d),
      });
      const stuck = await blockedTasks.start("t3", { repo: "acme/web", title: "b", instructions: "do it", goal: "pnpm test passes" });
      for (let i = 0; i < 3000 && blockedDone.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
      assert.equal(blockedRuns, 1, "a blocked run takes no more goal rounds");
      assert.deepEqual(blockedDone[0]?.goal, { met: false, reason: "needs the API key", rounds: 0, blocked: true });
      assert.equal(blockedTasks.get(stuck.id)?.state, "blocked");
      assert.deepEqual(parseVerdict('{"met": true, "blocked": true, "reason": "asks which key"}'), { met: false, reason: "asks which key", blocked: true });
      // Investigate: read-only, its own prompt, nothing to ship.
      const asked = await goalTasks.start("t2", { repo: "acme/web", title: "why", instructions: "why is the header sticky?", investigate: true });
      for (let i = 0; i < 3000 && goalDone.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
      assert.equal(goalDone[1]?.kind, "investigate");
      assert.ok(goalPrompts.at(-1)?.includes("code investigator") && goalPrompts.at(-1)?.includes("why is the header sticky?"));
      await assert.rejects(goalTasks.stageShip({ id: asked.id, title: "x", body: "", draft: false }, () => "r"), /read-only investigate/);
      // Steering the run never picked up (no tool call after it) resumes the session before code.done, so it is not lost.
      const lateCount = goalPrompts.length;
      const late = await goalTasks.start("t2", { repo: "acme/web", title: "late", instructions: "small fix" });
      assert.deepEqual(goalTasks.send(late.id, "and the footer"), { id: late.id, delivered: "steer" });
      for (let i = 0; i < 3000 && goalDone.length < 3; i++) await new Promise((r) => setTimeout(r, 5));
      assert.equal(goalPrompts.length, lateCount + 2);
      assert.ok(goalPrompts.at(-1)?.includes("sent while you were finishing") && goalPrompts.at(-1)?.includes("and the footer"));
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(goalDone.length, 3, "one code.done after the follow-up");
      // Regression caught: what was sent while the judge read the report was dropped, though code_send had answered that it was delivered.
      const midPrompts: string[] = [];
      const midDone: CodeDone[] = [];
      const midTasks: CodeTasks = new CodeTasks({
        dir: join(tmp, "code-mid"), run: fakeGit, clone: fakeClone,
        coder: async ({ prompt, onSession }) => { midPrompts.push(prompt); onSession("j1"); return { ok: true, text: "done" }; },
        judge: async () => { if (midPrompts.length === 1) midTasks.send(midTasks.list("t7")[0]!.id, "and the sidebar"); return { met: true, reason: "r" }; },
        onDone: (_t, d) => midDone.push(d),
      });
      await midTasks.start("t7", { repo: "acme/web", title: "mid", instructions: "small fix", goal: "it is fixed" });
      for (let i = 0; i < 3000 && midDone.length < 1; i++) await new Promise((r) => setTimeout(r, 5));
      assert.equal(midPrompts.length, 2);
      assert.ok(midPrompts[1]?.includes("and the sidebar"), midPrompts[1]);
      assert.deepEqual(parseVerdict('ok {"met": false, "reason": "no tests"}'), { met: false, reason: "no tests" });
      assert.throws(() => parseVerdict("dunno"), /no verdict/);
  passed = true;
} finally {
  await finish(passed);
}
