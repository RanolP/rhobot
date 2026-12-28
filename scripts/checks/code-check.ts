// Checks: code-check (a code task's check command decides whether it is done: the files it passed on). Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CodeTasks, checkCommand, checkOutcome, type CodeDone } from "../../src/code/code-tasks.ts";
import type { Runner } from "../../src/supervisor/run.ts";
import { tmp, until, finish } from "../check-light.ts";
import { fakeClone, fakeGit } from "../check-fake-git.ts";

let passed = false;
try {
  // Regression caught: a report that says the tests pass was enough. With a check, the command itself must have passed on the
  // final files: never run, failed, or passed before a later edit all go on, whatever the judge says; a commit changes no file.
  const done: CodeDone[] = [];
  const prompts: string[] = [];
  // A worktree with an index, whose tree is made of the names in it (task-git has the real one, which a commit does not change).
  const run: Runner = async (cmd, args, cwd, keep) => {
    if (cmd === "env") return { code: 0, output: args.includes("write-tree") ? `${createHash("sha1").update(readdirSync(cwd).join()).digest("hex")}\n` : "" };
    if (args[0] === "rev-list") return { code: 0, output: "1\n" };
    const answer = await fakeGit(cmd, args, cwd, keep);
    if (args.includes("worktree") && args.includes("add")) {
      const own = join(tmp, "own");
      mkdirSync(own, { recursive: true });
      writeFileSync(join(own, "index"), "");
      writeFileSync(join(args.at(-2)!, ".git"), `gitdir: ${own}\n`);
    }
    return answer;
  };
  const tasks = new CodeTasks({
    dir: join(tmp, "code"), run, clone: fakeClone, onDone: (_t, d) => done.push(d),
    coder: async ({ dir, prompt, onSession, check }) => {
      prompts.push(prompt);
      onSession("k1");
      const run = prompts.length;
      if (run === 2) await check?.onResult(false, "1 test failed");
      if (run === 3) { await check?.onResult(true, "ok"); writeFileSync(join(dir, "late.txt"), "x"); }
      if (run === 4) await check?.onResult(true, "ok");
      if (run === 5) writeFileSync(join(dir, "after.txt"), "x");
      return { ok: true, text: "all tests pass" };
    },
    judge: async () => ({ met: true, reason: "the report says so" }),
    maxRounds: 3,
  });
  await assert.rejects(tasks.start("t1", { repo: "acme/web", title: "k", instructions: "do it", check: "a\nb" }), /one foreground command/);
  const task = await tasks.start("t1", { repo: "acme/web", title: "k", instructions: "do it", check: "pnpm test" });
  await until(() => done.length === 1, "the checked run");
  const line = checkCommand(join(tmp, "code", "work", task.id), "pnpm test");
  assert.ok(prompts[0]?.includes(line), prompts[0]);
  assert.ok(prompts[1]?.includes("never run") && prompts[2]?.includes("1 test failed") && prompts[3]?.includes("files changed after"), prompts.slice(1).join("\n---\n"));
  assert.deepEqual([prompts.length, done[0]?.goal?.met, done[0]?.goal?.rounds, done[0]?.check], [4, true, 3, { command: "pnpm test", passed: true }]);
  // Out of rounds with new edits: reported unmet, and the ship question says so.
  delete tasks.get(task.id)!.goalMet;
  tasks.send(task.id, "one more thing");
  await until(() => done.length === 2, "the follow-up");
  assert.deepEqual([done[1]?.goal?.met, done[1]?.check?.passed], [false, false]);
  let asked = "";
  await tasks.stageShip({ id: task.id, title: "k", body: "", draft: false }, (q) => { asked = q; return "gq"; });
  assert.match(asked, /통과한 기록이 없어: pnpm test/);

  // What a finished Bash call says about the check.
  const bash = (command: string, tool_response: unknown) => ({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command }, tool_response });
  const out = { stdout: "ok", stderr: "", interrupted: false };
  assert.deepEqual(checkOutcome(line, bash(line, out)), { ok: true, output: "ok" });
  assert.equal(checkOutcome(line, bash(`${line} | tail`, out)), undefined, "a pipe hides the exit code");
  for (const r of [{ ...out, backgroundTaskId: "b1" }, { ...out, interrupted: true }, { ...out, returnCodeInterpretation: "No matches found" }, "text"]) assert.equal(checkOutcome(line, bash(line, r))?.ok, false, JSON.stringify(r));
  assert.deepEqual(checkOutcome(line, { hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command: line }, error: "Exit code 1" }), { ok: false, output: "Exit code 1" });
  passed = true;
} finally {
  await finish(passed);
}
