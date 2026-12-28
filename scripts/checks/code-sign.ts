// Checks: code-sign (a code task's commits are signed the way the user's git config says, against real git; code-ship has when). Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { signCommits } from "../../src/code/task-sign.ts";
import { runCommand } from "../../src/supervisor/releases.ts";
import { tmp, finish } from "../check-light.ts";
import { bareRepo, checkOut, cloneRepo, commitAll, commitText, rev } from "../check-git.ts";

let passed = false;
try {
  // Regression caught: the sandbox commits unsigned, and a ship pushed those commits as they were although the user's git
  // config signs every commit, so they showed as unsigned on GitHub.
  const origin = join(tmp, "origin.git");
  const files = { "README.md": "hi\n" };
  const base = bareRepo(origin, files);
  // The system's own signer, which refuses while the key is not there: macOS looks for 0.2 s (once 2.6 s) at a program it has not run before, such as a script written here.
  const key = join(tmp, "key");
  const dir = join(tmp, "clone");
  cloneRepo(origin, dir, base, `[commit]\n\tgpgsign = true\n[gpg]\n\tformat = ssh\n[gpg "ssh"]\n\tprogram = /usr/bin/ssh-keygen\n[user]\n\tsigningkey = ${JSON.stringify(key)}\n`);
  checkOut(dir, "task", base, files);
  /** Every commit from sha down to the base, without its parent and signature. */
  const factsBelow = (sha: string | undefined): string[] => (sha === undefined || sha === base ? [] : [commitText(dir, sha).replace(/^parent .*\n/m, "").replace(/^gpgsig .*\n(?: .*\n)*/m, ""), ...factsBelow(rev(dir, `${sha}^`))]);

  const one = commitAll(dir, "change 1", { ...files, "f1.txt": "x" });
  await assert.rejects(signCommits(runCommand, dir), /signing commit .* failed: [^]*No such file/);
  assert.equal(rev(dir, "HEAD"), one, "a failed signing leaves the branch");

  assert.equal((await runCommand("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key], tmp)).code, 0);
  const two = commitAll(dir, "change 2", { ...files, "f1.txt": "x", "f2.txt": "x" });
  const before = factsBelow(two);
  assert.equal(before.length, 2);
  const signed = await signCommits(runCommand, dir);
  const head = rev(dir, "HEAD") ?? "";
  assert.deepEqual([...signed], [[one, rev(dir, `${head}^`)], [two, head]], "old sha to signed sha, and the branch at the last");
  assert.equal(rev(dir, "refs/heads/task"), head);
  for (const sha of signed.values()) assert.match(commitText(dir, sha), /^gpgsig -----BEGIN SSH SIGNATURE-----/m, "every commit is signed");
  assert.deepEqual(factsBelow(head), before, "signing keeps trees, people, dates and messages");
  assert.equal((await signCommits(runCommand, dir)).size, 0, "what is signed stays as it is");
  passed = true;
} finally {
  await finish(passed);
}
