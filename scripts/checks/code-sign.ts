// Checks: code-sign (a code task's commits are signed the way the user's git config says, against real git). Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { CodeTasks, type CodeDone, type CodeShipped } from "../../src/code/code-tasks.ts";
import { runCommand, type Runner } from "../../src/supervisor/releases.ts";
import { tmp, until, finish } from "../check-light.ts";
import { bareRepo, cloneRepo, commitAll, commitText, gitOnceCloned, rev } from "../check-git.ts";

let passed = false;
try {
  // Regression caught: the sandbox commits unsigned, and a ship pushed those commits as they were although the user's git
  // config signs every commit, so they showed as unsigned on GitHub. Signed only at the push, the shas reported, reviewed and
  // approved were not the pushed ones: they are signed when the run ends. A signer that refuses stops the ship question.
  const origin = join(tmp, "origin.git");
  const base = bareRepo(origin, { "README.md": "hi\n" });
  // The system's own signer, which refuses while the key is not there: macOS looks for 0.2 s (once 2.6 s) at a program it has not run before, such as a script written here.
  const key = join(tmp, "key");
  const signing = `[commit]\n\tgpgsign = true\n[gpg]\n\tformat = ssh\n[gpg "ssh"]\n\tprogram = /usr/bin/ssh-keygen\n[user]\n\tsigningkey = ${JSON.stringify(key)}\n`;
  const doneCode: CodeDone[] = [];
  const run: Runner = async (cmd, args, cwd, keep) => (cmd === "gh" ? { code: 0, output: "https://github.com/acme/web/pull/7\n" } : gitOnceCloned(cmd, args, cwd, keep));
  let runs = 0;
  let files: Record<string, string> = { "README.md": "hi\n" };
  const tasks = new CodeTasks({
    dir: join(tmp, "code"), run, clone: async (_repo, path) => cloneRepo(origin, path, base, signing), onDone: (_t, d) => doneCode.push(d),
    coder: async ({ dir, onSession }) => {
      onSession("s");
      runs++;
      commitAll(dir, `change ${runs}`, (files = { ...files, [`f${runs}.txt`]: "x" }));
      return { ok: true, text: `did ${runs}` };
    },
  });
  const started = await tasks.start("t1", { repo: "acme/web", title: "fix", instructions: "fix the header" });
  await until(() => doneCode.length === 1, "the first run");
  assert.ok(doneCode[0]?.ok === true && /not signed yet, code_ship tries again: signing commit .* failed: [^]*No such file/.test(doneCode[0].text), doneCode[0]?.text);
  const workDir = join(tmp, "code", "work", started.id);
  /** Every commit from sha down to the base, without its parent and signature. */
  const factsBelow = (sha: string | undefined): string[] => (sha === undefined || sha === base ? [] : [commitText(workDir, sha).replace(/^parent .*\n/m, "").replace(/^gpgsig .*\n(?: .*\n)*/m, ""), ...factsBelow(rev(workDir, `${sha}^`))]);
  const headOf = () => rev(workDir, "HEAD") ?? "";
  const unsignedHead = headOf();
  const before = factsBelow(unsignedHead);
  assert.equal(before.length, 1);
  const questions: string[] = [];
  const ask = (q: string) => { questions.push(q); return `req${questions.length}`; };
  await assert.rejects(tasks.stageShip({ id: started.id, title: "Fix header", body: "what and why", draft: false }, ask), /signing commit .* failed/);
  assert.equal(questions.length, 0, "nothing unsigned is asked about");
  assert.equal(headOf(), unsignedHead, "a failed signing leaves the branch");
  assert.equal((await runCommand("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key], tmp)).code, 0);
  tasks.send(started.id, "one more");
  await until(() => doneCode.length === 2, "the second run");
  const signedHead = headOf();
  assert.match(commitText(workDir, signedHead), /^gpgsig /m, "signed by the time the run is reported");
  const signedDone = doneCode[1];
  assert.ok(signedDone?.commits.includes(signedHead.slice(0, 7)) && signedDone.text.includes(`→ ${signedHead.slice(0, 7)}`), JSON.stringify(signedDone));
  const shipped: CodeShipped[] = [];
  await tasks.stageShip({ id: started.id, title: "Fix header", body: "what and why", draft: false }, ask);
  tasks.resolveShip("req1", true, (_t, s) => shipped.push(s));
  await until(() => shipped.length === 1, "the ship");
  assert.equal(shipped[0]?.ok, true, shipped[0]?.error);
  const pushed: string[] = [];
  for (let sha = rev(origin, `refs/heads/${started.branch}`); sha !== undefined && sha !== base; sha = rev(origin, `${sha}^`)) pushed.push(sha);
  assert.equal(pushed.length, 2);
  for (const sha of pushed) assert.match(commitText(origin, sha), /^gpgsig -----BEGIN SSH SIGNATURE-----/m, "every pushed commit is signed");
  assert.deepEqual(factsBelow(rev(workDir, "HEAD^")), before, "signing keeps trees, people, dates and messages");
  assert.equal(signedHead, pushed[0], "what was reported and approved is what is pushed");
  assert.equal(signedDone?.dirty, false);
  passed = true;
} finally {
  await finish(passed);
}
