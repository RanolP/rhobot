// Checks: private-packages (a code task's private npm packages are fetched on the host, the token never reaching the task). Run alone: node scripts/checks/private-packages.ts.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { miseCandidates } from "../../src/config/paths.ts";
import { CodeTasks, type CodeDone } from "../../src/code/code-tasks.ts";
import { fetchPrivatePackages, pinnedPackages, privatePackagesNote, usesPrivatePackages } from "../../src/code/private-packages.ts";
import { runCommand, type Runner } from "../../src/supervisor/releases.ts";
import { finish } from "../check-light.ts";

let passed = false;
const TOKEN ="gho_abcDEF123";
const npmrc = "@acme:registry=https://npm.pkg.github.com/\n//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}\n";
const packageJson = '{\n  "packageManager": "pnpm@8.15.5"\n}\n';
// Lockfile 6 (leading slash) and 9 (quoted), importers that only name a package, a peer suffix, and another owner's package.
const lockfile = `lockfileVersion: '6.0'

dependencies:
  '@acme/base':
    specifier: 1.0.0
    version: 1.0.0

packages:

  /@acme/base@1.0.0:
    resolution: {integrity: sha512-x}

  /@acme/ui@2.1.0-beta.1(@acme/base@1.0.0)(react@19.3.1):
    resolution: {integrity: sha512-y}

  '@acme/icons@3.0.0':
    resolution: {integrity: sha512-z}

  /@other/secret@9.9.9:
    resolution: {integrity: sha512-w}
`;
const pinned = ["@acme/base@1.0.0", "@acme/icons@3.0.0", "@acme/ui@2.1.0-beta.1"];

assert.equal(usesPrivatePackages("Acme/web", npmrc), true);
assert.equal(usesPrivatePackages("other/web", npmrc), false, "only the repo owner's own scope");
assert.equal(usesPrivatePackages("acme/web", "@acme:registry=https://npm.pkg.github.com.evil.example/\n"), false);
assert.equal(usesPrivatePackages("acme/web", ""), false);
assert.deepEqual(pinnedPackages("acme/web", lockfile), pinned);

// A background service's PATH lacks nix-darwin's per-user profile, where mise may be the only copy.
assert.ok(miseCandidates().includes(`/etc/profiles/per-user/${userInfo().username}/bin/mise`), "mise is looked for in the per-user nix profile");

const root = await mkdtemp(join(tmpdir(), "rhobot-private-"));
try {
  const scratch = join(root, "scratch");
  const storeDir = join(root, "store");
  await mkdir(storeDir);
  const seen: { cmd: string; args: string[]; npmrc?: string }[] = [];
  const host = (answer: { code: number; output: string }, login = `${TOKEN}\n`): Runner => async (cmd, args, cwd) => {
    if (cmd === "gh") return { code: 0, output: login };
    assert.equal(statSync(join(cwd, ".npmrc")).mode & 0o077, 0, "nobody else reads the token's file");
    seen.push({ cmd, args, npmrc: readFileSync(join(cwd, ".npmrc"), "utf8") });
    return answer;
  };
  const input = { repo: "acme/web", packageJson, lockfile, storeDir, scratch, pnpm: (v: string) => ({ cmd: "mise", args: [`pnpm@${v}`] }) };

  const good = await fetchPrivatePackages({ ...input, run: host({ code: 0, output: "" }) });
  assert.deepEqual(good, { packages: pinned });
  assert.deepEqual(seen[0]?.args, ["pnpm@8.15.5", "store", "add", "--store-dir", storeDir, ...pinned], "the repo's own pnpm, only the owner's packages");
  assert.ok(seen[0]?.npmrc?.includes(TOKEN) && !JSON.stringify(seen[0].args).includes(TOKEN), "the token is in the file, not on the command line");
  assert.deepEqual(readdirSync(scratch), [], "the token's file is gone afterwards");

  const refused = await fetchPrivatePackages({ ...input, run: host({ code: 1, output: `ERR_PNPM_FETCH_401 used: Bearer ${TOKEN}` }) });
  assert.ok(refused.error?.includes("read:packages") && !refused.error.includes(TOKEN), refused.error);
  assert.deepEqual(readdirSync(scratch), []);
  assert.ok(privatePackagesNote(refused).includes("could not be downloaded"));
  assert.match((await fetchPrivatePackages({ ...input, run: host({ code: 0, output: "" }, "not logged in") })).error ?? "", /no login/);
  assert.match((await fetchPrivatePackages({ ...input, packageJson: "{}", run: host({ code: 0, output: "" }) })).error ?? "", /pins no pnpm/);

  // A task on such a repo works in a cache of its owner's, which other owners' tasks are never given, and its agent is told what is there.
  const git = async (args: string[], cwd: string) => { const r = await runCommand("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], cwd); assert.equal(r.code, 0, r.output); };
  const seed = join(root, "seed");
  await mkdir(seed);
  await git(["init", "-q", "-b", "main"], seed);
  for (const [name, text] of [[".npmrc", npmrc], ["package.json", packageJson], ["pnpm-lock.yaml", lockfile]] as const) await writeFile(join(seed, name), text);
  await git(["add", "."], seed);
  await git(["commit", "-qm", "init"], seed);
  const runs: { cacheDir: string; prompt: string }[] = [];
  const done: CodeDone[] = [];
  const dir = join(root, "code");
  const tasks = new CodeTasks({
    dir,
    run: async (cmd, args, cwd, keep) => (args.includes("store") || cmd === "gh" ? host({ code: 0, output: "" })(cmd, args, cwd) : runCommand(cmd, args, cwd, keep)),
    clone: async (_repo, path) => { await git(["clone", "-q", seed, path], root); await git(["config", "commit.gpgsign", "false"], path); },
    coder: async ({ cacheDir, prompt, onSession }) => { onSession("s"); runs.push({ cacheDir, prompt }); return { ok: true, text: "done" }; },
    onDone: (_t, d) => done.push(d),
  });
  const finished = async (n: number) => { for (let i = 0; i < 250 && done.length < n; i++) await new Promise((r) => setTimeout(r, 20)); assert.equal(done.length, n); };
  await tasks.start("t", { repo: "acme/web", title: "a", instructions: "x" });
  await finished(1);
  assert.equal(runs[0]?.cacheDir, join(dir, "private-cache", "acme"));
  assert.ok(runs[0].prompt.includes("[private packages]") && !runs[0].prompt.includes(TOKEN), runs[0].prompt.slice(-600));
  await tasks.start("t", { repo: "other/web", title: "b", instructions: "x" });
  await finished(2);
  assert.equal(runs[1]?.cacheDir, join(dir, "cache"), "another owner's task cannot read them");
  assert.ok(!runs[1].prompt.includes("[private packages]"));
  assert.ok(!existsSync(join(dir, "cache", "pnpm-store")));
  passed = true;
} finally {
  await rm(root, { recursive: true, force: true });
  await finish(passed);
}
