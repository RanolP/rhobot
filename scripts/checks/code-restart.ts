// Checks: code-restart (steering, moving and restarting a code task). Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { codeStatus } from "../../src/code/code-status.ts";
import { CodeTasks, type CodeDone, type Coder } from "../../src/code/code-tasks.ts";
import { splitCodeTasksLine } from "../../src/code/split.ts";
import { tmp, until, finish } from "../check-light.ts";
import { fakeClone, fakeGit } from "../check-fake-git.ts";

let passed = false;
try {
  // The runs of one task, from its start through steering, a move to another thread and a follow-up, to every kind of restart.
  const doneCode: [string, CodeDone][] = [];
  const prompts: { prompt: string; resume?: string }[] = [];
  let release: () => void = () => undefined;
  let steered: string | undefined;
  const coder: Coder = async ({ prompt, resume, onSession, onActivity, onProgress, steer }) => {
    onProgress("하나 / 둘 / 셋");
    prompts.push({ prompt, ...(resume === undefined ? {} : { resume }) });
    onSession("sess-1");
    onActivity("Bash npm test");
    if (prompts.length === 1) await new Promise<void>((r) => { release = r; });
    steered ??= steer();
    return { ok: true, text: `did ${prompts.length}`, costUsd: 0.5 };
  };
  const dir = join(tmp, "code");
  const tasks = new CodeTasks({ dir, run: fakeGit, clone: fakeClone, coder, onDone: (t, d) => doneCode.push([t, d]) });
      const started = await tasks.start("t1", { repo: "acme/web", title: "fix", instructions: "fix the header" });
      assert.equal(started.base, "main", "the remote default branch");
      assert.equal(started.branch, `rhobot/code/${started.id}`);
      await until(() => prompts.length === 1, "the first run");
      assert.ok(prompts[0]?.prompt.includes("fix the header") && prompts[0].prompt.includes("Never push"));
      assert.deepEqual(tasks.send(started.id, "also the footer"), { id: started.id, delivered: "steer" });
      assert.equal((tasks.list("t1")[0] as { activity: string[] }).activity.length, 1);
      // code_status rows stay short however long the goals and reports of finished tasks are; id gives one whole.
      const long = "g".repeat(50_000);
      const live = tasks.list("t1")[0]!;
      assert.equal(live.progress?.text, "하나 / 둘 / 셋");
      assert.ok(JSON.stringify(codeStatus([live])).includes("하나 / 둘 / 셋"), "a listing says how far a running task is");
      const statusOf = [live, { ...live, id: "ct_old", state: "done" as const, goal: long, followUp: long, goalCheck: long, report: long }, { ...live, id: "ct_bad", state: "failed" as const, goal: long, goalCheck: long }];
      const rows = JSON.stringify(codeStatus(statusOf));
      assert.ok(rows.length < 3_000 && rows.includes("npm test") && rows.includes("ct_old") && rows.includes("ggg"), `${rows.length}`);
      assert.equal((codeStatus(statusOf, "ct_old") as { report: string }).report, long);
      assert.throws(() => codeStatus(statusOf, "ct_none"), /no code task/);
      // Many finished tasks: the latest come first, the oldest are only counted, and an old unfinished one still shows.
      const many = Array.from({ length: 200 }, (_, i) => ({ ...live, id: `ct_${i}`, state: i === 0 ? "blocked" as const : "done" as const, startedAt: new Date(i * 60_000).toISOString() }));
      const listed = codeStatus(many) as { id?: string; olderDone?: number }[];
      assert.deepEqual([listed.length, listed[0]?.id, listed.at(-2)?.id, listed.at(-1)?.olderDone], [42, "ct_199", "ct_0", 159]);
      // A split takes a running task along: only its owner's, the same answer twice, and code.done goes to the new thread.
      assert.deepEqual(tasks.adopt([started.id], "t9", "t2"), [], "another thread's task stays");
      const payload = { title: "x", brief: "y", codeTasks: [started.id, "ct_gone"], from: "t1" };
      const adopt = tasks.adopt.bind(tasks);
      assert.equal(splitCodeTasksLine(adopt, "t2", { title: "x", brief: "y" }), undefined);
      const line = splitCodeTasksLine(adopt, "t2", payload) ?? "";
      assert.ok(line.includes(`${started.id} (running): fix`) && line.includes("ct_gone: 옮기지 못함"), line);
      assert.equal(splitCodeTasksLine(adopt, "t2", payload), line, "a redelivered split says the same");
      assert.deepEqual([tasks.list("t1").length, tasks.list("t2").length], [0, 1]);
      release();
      for (let i = 0; i < 3000 && doneCode.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
      const first = doneCode[0];
      assert.equal(first?.[0], "t2", "the thread it moved to hears the end");
      tasks.adopt([started.id], "t2", "t1");
      assert.equal(first?.[1].ok, true);
      assert.ok(first?.[1].text.includes("did 1"));
      assert.ok(steered?.includes("also the footer"), "steering reached the run");
      assert.equal(tasks.get(started.id)?.state, "done");
      assert.deepEqual(tasks.send(started.id, "now the sidebar"), { id: started.id, delivered: "resumed" });
      for (let i = 0; i < 3000 && doneCode.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
      assert.equal(prompts[1]?.resume, "sess-1", "a follow-up resumes the session");
      // The limit restarts with each run: a resumed session told only "2 hours after it starts" counts from its first start and quits early.
      const cutOff = Date.parse(/stopped at (\S+)/.exec(prompts[1]?.prompt ?? "")?.[1] ?? "");
      assert.ok(cutOff > Date.now() + 7_000_000 && cutOff <= Date.now() + 7_200_000, "a resumed run is told its own time limit");
      assert.equal(doneCode[1]?.[1].costUsd, 1, "the cost of every run");
      // A restart: a task left running resumes its own session by itself, with the steering that had not reached it.
      const file = join(dir, "tasks.json");
      const saved = JSON.parse(await readFile(file, "utf8")) as { state: string; queued?: string[]; restarts?: number }[];
      saved[0]!.state = "running";
      saved[0]!.queued = ["also the logo"];
      await writeFile(file, JSON.stringify(saved));
      const after: CodeDone[] = [];
      const restarted = new CodeTasks({ dir: dir, run: fakeGit, coder, onDone: (_t, d) => after.push(d) });
      const promptsBefore = prompts.length;
      restarted.recover();
      for (let i = 0; i < 3000 && after.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
      assert.equal(prompts[promptsBefore]?.resume, "sess-1", "the restart resumes the same session");
      assert.ok(prompts[promptsBefore]?.prompt.includes("restarted") && prompts[promptsBefore].prompt.includes("also the logo"), prompts[promptsBefore]?.prompt);
      assert.equal(after[0]?.ok, true, "the resumed run finishes and reports");
      assert.equal(restarted.get(started.id)?.state, "done");
      assert.equal(restarted.get(started.id)?.queued, undefined);
      // Steering a stopped run never read is dropped when the task is resumed: a later restart must not deliver it.
      const stopped = JSON.parse(await readFile(file, "utf8")) as { state: string; queued?: string[] }[];
      stopped[0]!.state = "interrupted";
      stopped[0]!.queued = ["an order from before the stop"];
      await writeFile(file, JSON.stringify(stopped));
      const afterStop: CodeDone[] = [];
      const resumed = new CodeTasks({ dir: dir, run: fakeGit, coder, onDone: (_t, d) => afterStop.push(d) });
      resumed.send(started.id, "go on");
      assert.equal(resumed.get(started.id)?.queued, undefined, "stale steering stays queued");
      for (let i = 0; i < 3000 && afterStop.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
      // Regression caught: a few deploys while a task runs count as a crash loop and stop it.
      const deployed = JSON.parse(await readFile(file, "utf8")) as { state: string; restarts?: number }[];
      deployed[0]!.state = "running";
      await writeFile(file, JSON.stringify(deployed));
      let resumes = 0;
      const told: CodeDone[] = [];
      const processes: CodeTasks[] = [];
      for (let i = 1; i <= 5; i++) {
        const running = new CodeTasks({ dir: dir, run: fakeGit, onDone: (_t, d) => told.push(d), coder: ({ signal }) => new Promise((_resolve, reject) => { resumes++; signal.addEventListener("abort", () => reject(new Error("aborted"))); }) });
        running.recover();
        await until(() => resumes === i, `resume ${i}: a restart in good order does not count toward the cap`);
        running.stopping();
        processes.push(running);
      }
      // Each still holds its run's time limit, which would keep this check alive for hours.
      for (const running of processes) running.stop(started.id);
      await until(() => told.length === processes.length, "every process to end");
      assert.equal(told.length, processes.length);
      // Resumed too many times in a row (a crash loop): reported interrupted once instead of resuming again.
      const looped = JSON.parse(await readFile(file, "utf8")) as { state: string; restarts?: number }[];
      looped[0]!.state = "running";
      looped[0]!.restarts = 3;
      await writeFile(file, JSON.stringify(looped));
      const after2: CodeDone[] = [];
      const restarted2 = new CodeTasks({ dir: dir, run: fakeGit, coder, onDone: (_t, d) => after2.push(d) });
      const promptsBefore2 = prompts.length;
      restarted2.recover();
      for (let i = 0; i < 3000 && after2.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
      assert.equal(after2[0]?.ok, false);
      assert.equal(prompts.length, promptsBefore2, "no resume past the cap");
      assert.equal(restarted2.get(started.id)?.state, "interrupted");
  passed = true;
} finally {
  await finish(passed);
}
