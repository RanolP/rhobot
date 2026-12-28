// Checks: code-ship (a code task's commits reported, signed, asked about and shipped on a yes; code-push and code-sign have the git of it). Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { CodeTasks, type CodeDone, type CodeShipped } from "../../src/code/code-tasks.ts";
import type { Runner } from "../../src/supervisor/releases.ts";
import { tmp, until, finish } from "../check-light.ts";
import { fakeClone, fakeGit } from "../check-git.ts";

const shaOf = (text: string): string => createHash("sha1").update(text).digest("hex");
const BASE = shaOf("base");
const MOVED = shaOf("moved base");

/** Git and gh for one task whose branch holds commits, oldest first, by message; origin's main moves after the first fetch. signs: what a signer does, none without it. */
function repo(signs?: () => boolean) {
  const at = { commits: [] as { sha: string; message: string; signed?: boolean }[], origin: BASE, pushes: [] as string[][], gh: [] as string[][] };
  const commit = (message: string): string => { at.commits.push({ sha: shaOf(message), message }); return shaOf(message); };
  let fetches = 0;
  const run: Runner = async (cmd, all, cwd, keep) => {
    const ok = (output = "") => ({ code: 0, output });
    if (cmd === "gh") { at.gh.push(all); return ok("https://github.com/acme/web/pull/7\n"); }
    const args = all[0] === "-C" ? all.slice(2) : all;
    const lines = at.commits.map((c) => `${c.sha.slice(0, 7)} ${c.message}\n`).reverse().join("");
    if (cmd === "env" && args.includes("commit-tree")) return signs?.() === true ? ok(`${shaOf(`signed ${args.at(-2)?.trim()}`)}\n`) : { code: 1, output: "error: No such file or directory: the key" };
    switch (args[0]) {
      case "config": return args.includes("user.email") ? ok("t@t\n") : signs === undefined ? { code: 1, output: "" } : ok("true\n");
      case "fetch": if (++fetches > 1) at.origin = MOVED; return ok();
      case "log": return ok(lines);
      case "diff": return ok(lines === "" ? "" : ` f${at.commits.length}.txt | 1 +\n`);
      case "push": at.pushes.push(args); return ok();
      case "rev-list": return ok(args.includes("--count") ? `${at.commits.length}\n` : at.commits.map((c) => `${c.sha}\n`).join(""));
      case "cat-file": {
        const c = at.commits.find((one) => one.sha === args[2])!;
        return ok(`tree ${BASE}\nauthor t <t@t> 1700000000 +0000\ncommitter t <t@t> 1700000000 +0000\n${c.signed === true ? "gpgsig x\n" : ""}\n${c.message}\n`);
      }
      case "update-ref":
        at.commits = at.commits.map((c) => (c.signed === true ? c : { ...c, sha: shaOf(`signed ${c.message}`), signed: true }));
        assert.equal(args.at(-2), at.commits.at(-1)?.sha, "the branch moves to the last signed commit");
        return ok();
      case "rev-parse":
        if (args.at(-1) === "HEAD") return ok(`${at.commits.at(-1)?.sha ?? at.origin}\n`);
        if (args.includes("--short")) return ok(`${at.origin.slice(0, 7)}\n`);
    }
    return fakeGit(cmd, all, cwd, keep);
  };
  return { at, commit, run };
}

let passed = false;
try {
  await reportsAndShips();
  await signsFirst();
  passed = true;
} finally {
  await finish(passed);
}

async function reportsAndShips(): Promise<void> {
  const { at, commit, run } = repo();
  const doneCode: CodeDone[] = [];
  const prompts: string[] = [];
  const steered: (string | undefined)[] = [];
  let release: () => void = () => undefined;
  const held = new Promise<void>((r) => { release = r; });
  const tasks = new CodeTasks({
    dir: join(tmp, "code"), run, clone: fakeClone, onDone: (_t, d) => doneCode.push(d),
    coder: async ({ prompt, steer, onSession }) => {
      prompts.push(prompt);
      onSession("s");
      const n = prompts.length;
      if (n === 1) await held;
      steered.push(steer());
      commit(`change ${n}`);
      return { ok: true, text: `did ${n}`, costUsd: 0.5 };
    },
  });
  await assert.rejects(tasks.start("t1", { repo: "bad repo", title: "x", instructions: "y" }), /owner\/name/);
  const started = await tasks.start("t1", { repo: "acme/web", title: "fix", instructions: "fix the header" });
  assert.equal(started.base, "main", "the remote default branch");
  assert.equal(started.branch, `rhobot/code/${started.id}`);
  tasks.send(started.id, "also the footer");
  release();
  await until(() => doneCode.length === 1, "the first run");
  const first = doneCode[0];
  assert.ok(first?.commits.includes("change 1") && first.diffstat.includes("f1.txt"), JSON.stringify(first));
  assert.ok(first?.text.includes("did 1") && first.costUsd === 0.5 && first.dirty === false);
  assert.ok(steered[0]?.includes("also the footer"), "steering reached the run");
  // A follow-up is told where the base is now (task-git has the fetch).
  assert.deepEqual(tasks.send(started.id, "now the sidebar"), { id: started.id, delivered: "resumed" });
  await until(() => doneCode.length === 2, "the follow-up");
  assert.ok(prompts[1]?.includes(`origin/main is at ${MOVED.slice(0, 7)}`) && !prompts[0]?.includes("[origin]"), prompts[1]);
  assert.ok(doneCode[1]?.commits.includes("change 2") && doneCode[1].costUsd === 1);

  // Ship: asked first; a refusal pushes nothing, an approval pushes the branch and opens the PR.
  const questions: string[] = [];
  const ask = (q: string) => { questions.push(q); return `req${questions.length}`; };
  await assert.rejects(tasks.stageShip({ id: "ct_nope", title: "t", body: "b", draft: false }, ask), /no code task/);
  // Regression caught: after a direct push onto the base, the fixes made later in the same task could not be shipped.
  (tasks.get(started.id) as { pr?: string }).pr = "https://github.com/acme/web/commit/abc";
  assert.deepEqual(await tasks.stageShip({ id: started.id, title: "Fix header", body: "what and why", draft: false, direct: true }, ask), { requestId: "req1" });
  assert.ok(questions[0]?.includes("커밋 2개") && questions[0].includes("change 1") && questions[0].includes("main에 바로 push할까?"), questions[0]);
  const shipped: [string, CodeShipped][] = [];
  assert.equal(tasks.resolveShip("req1", false, (t, s) => shipped.push([t, s])), "t1");
  assert.equal(tasks.resolveShip("req1", true, (t, s) => shipped.push([t, s])), undefined, "one answer per request");
  // The approval is bound to the commit it counted: a commit added after the question ships nothing.
  await tasks.stageShip({ id: started.id, title: "Fix header", body: "what and why", draft: true }, ask);
  assert.ok(questions[1]?.includes("커밋 2개") && questions[1].includes("(draft)"), questions[1]);
  const late = commit("late change");
  tasks.resolveShip("req2", true, (t, s) => shipped.push([t, s]));
  await until(() => shipped.length === 1, "the refused ship");
  assert.ok(shipped[0]?.[1].ok === false && /new commits since the ship question/.test(shipped[0][1].error ?? ""), JSON.stringify(shipped[0]));
  assert.deepEqual([at.gh, at.pushes], [[], []], "nothing pushed, no PR for an unapproved commit");
  shipped.length = 0;
  await tasks.stageShip({ id: started.id, title: "Fix header", body: "what and why", draft: false }, ask);
  assert.ok(questions[2]?.includes("커밋 3개"), questions[2]);
  tasks.resolveShip("req3", true, (t, s) => shipped.push([t, s]));
  await until(() => shipped.length === 1, "the ship");
  assert.deepEqual(at.pushes, [["push", "-u", "origin", `${late}:refs/heads/${started.branch}`]]);
  assert.deepEqual(shipped[0], ["t1", { id: started.id, repo: "acme/web", branch: started.branch, ok: true, url: "https://github.com/acme/web/pull/7" }]);
  assert.ok(at.gh[0]?.includes("--head") && at.gh[0].includes("main") && !at.gh[0].includes("--draft"));
  await assert.rejects(tasks.stageShip({ id: started.id, title: "again", body: "", draft: false }, ask), /already has a pull request/);
}

/** Regression caught: signed only at the push, the shas reported, reviewed and approved were not the pushed ones: they are signed when the run ends. A signer that refuses stops the ship question. */
async function signsFirst(): Promise<void> {
  let key = false;
  const { at, commit, run } = repo(() => key);
  const done: CodeDone[] = [];
  const tasks = new CodeTasks({
    dir: join(tmp, "code-signed"), run, clone: fakeClone, onDone: (_t, d) => done.push(d),
    coder: async ({ onSession }) => { onSession("s"); commit(`change ${done.length + 1}`); return { ok: true, text: "did it" }; },
  });
  const started = await tasks.start("t1", { repo: "acme/web", title: "fix", instructions: "fix the header" });
  await until(() => done.length === 1, "the first run");
  assert.ok(done[0]?.ok === true && /not signed yet, code_ship tries again: signing commit .* failed: [^]*No such file/.test(done[0].text), done[0]?.text);
  const questions: string[] = [];
  const ask = (q: string) => { questions.push(q); return "req1"; };
  const ship = { id: started.id, title: "Fix header", body: "what and why", draft: false };
  await assert.rejects(tasks.stageShip(ship, ask), /signing commit .* failed/);
  assert.equal(questions.length, 0, "nothing unsigned is asked about");
  key = true;
  tasks.send(started.id, "one more");
  await until(() => done.length === 2, "the second run");
  const head = shaOf("signed change 2");
  assert.ok(done[1]?.commits.includes(head.slice(0, 7)) && done[1].text.includes(`${shaOf("change 2").slice(0, 7)} → ${head.slice(0, 7)}`), JSON.stringify(done[1]));
  const shipped: CodeShipped[] = [];
  await tasks.stageShip(ship, ask);
  tasks.resolveShip("req1", true, (_t, s) => shipped.push(s));
  await until(() => shipped.length === 1, "the ship");
  assert.equal(shipped[0]?.ok, true, shipped[0]?.error);
  assert.equal(at.pushes[0]?.at(-1), `${head}:refs/heads/${started.branch}`, "what was reported and approved is what is pushed");
}
