// Checks: relay. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { loadSettings } from "../../src/config/settings.ts";
import { runCommand, type Runner } from "../../src/supervisor/releases.ts";
import { RelayClient } from "../../src/relay/client.ts";
import { SecretIntake } from "../../src/relay/secrets.ts";
import { REMOTE_SECRETS, RemoteTasks, type RemoteDone } from "../../src/relay/remote.ts";
import { CODE_SECRET_PATHS, CODE_TOOLCHAIN_PATHS, CodeTasks, codeStatus, codeToolPermission, coderEnv, listableParents, parseVerifyBlock, pnpmVirtualStore, parseVerdict, withShims, type CodeDone, type CodeShipped, type Coder } from "../../src/code/code-tasks.ts";
import { splitCodeTasksLine } from "../../src/threads/agent-thread.ts";
import { cfgDir, defaultsDir, settingsFile, until, router, finish } from "./fixture.ts";

let passed = false;
try {
  // ai. Regression caught: settings without a telegram section fail to load or turn the telegram interface on.
  await writeFile(settingsFile, JSON.stringify({ router: { backend: "claude", model: "haiku" }, prompts: { routing: "prompts/routing-prompt.md", agentThread: "prompts/agent-thread.md" } }));
  assert.deepEqual((await loadSettings({ configDir: cfgDir, defaultsDir })).telegram, { enabled: false, allowedUserIds: [] });
  // Regression caught: the panel setting is missing from the defaults (enabled on 7333) or accepts a port that cannot listen.
  assert.deepEqual((await loadSettings({ configDir: cfgDir, defaultsDir })).panel, { enabled: true, port: 7333 });
  await writeFile(settingsFile, JSON.stringify({ router: { backend: "claude", model: "haiku" }, prompts: { routing: "prompts/routing-prompt.md", agentThread: "prompts/agent-thread.md" }, panel: { port: 70000 } }));
  await assert.rejects(loadSettings({ configDir: cfgDir, defaultsDir }), /panel\.port/);

  // relay. Regression caught: a secret page envelope (encrypted as the browser page does) is not stored, is stored twice, leaks the
  // value into the event, or a relay key name is accepted; an OAuth callback through the relay misses its login or the socket protocol breaks.
  // A startup check that throws (a network blip) is retried; a lasting failure still throws.
  {
    const { retryThrown } = await import("../../src/config/secrets.ts");
    let tries = 0;
    assert.equal(await retryThrown(async () => { if (++tries < 3) throw new Error("ECONNRESET"); return true; }, undefined, [1, 1, 1]), true);
    assert.equal(tries, 3);
    await assert.rejects(retryThrown(async () => { throw new Error("down"); }, undefined, [1, 1]), /down/);
  }
  // The relay auto deploy runs wrangler only when relay/ changed since the last deploy, and never before the first setup.
  {
    const { relayAutoDeploy } = await import("../../src/relay/deploy.ts");
    const dir = await mkdtemp(join(tmpdir(), "rhobot-relay-deploy-"));
    await writeFile(join(dir, "worker.js"), "a");
    await writeFile(join(dir, "wrangler.toml"), "b");
    const runs: string[][] = [];
    const base = { relayDir: dir, stateFile: join(dir, "state.json"), log: () => {}, wrangler: async (args: string[]) => { runs.push(args); return ""; } };
    assert.equal(await relayAutoDeploy({ ...base, configured: async () => false }), "unconfigured");
    assert.equal(await relayAutoDeploy({ ...base, configured: async () => true }), "deployed");
    assert.equal(await relayAutoDeploy({ ...base, configured: async () => true }), "unchanged");
    await writeFile(join(dir, "worker.js"), "c");
    assert.equal(await relayAutoDeploy({ ...base, configured: async () => true }), "deployed");
    assert.equal(await relayAutoDeploy({ ...base, configured: async () => true, wrangler: async () => { throw new Error("no login"); } }), "unchanged");
    await writeFile(join(dir, "worker.js"), "d");
    assert.equal(await relayAutoDeploy({ ...base, configured: async () => true, wrangler: async () => { throw new Error("no login"); } }), "failed");
    assert.deepEqual(runs, [["deploy"], ["deploy"]]);
    await rm(dir, { recursive: true, force: true });
  }
  {
    const kept = new Map<string, string>();
    const stored: [string, string][] = [];
    const intake = new SecretIntake({ store: { async get(n) { return kept.get(n); }, async set(n, v) { kept.set(n, v); } }, relayUrl: () => "https://relay.example.workers.dev", onStored: (t, n) => stored.push([t, n]) });
    await assert.rejects(intake.request("t1", "relay-host-key"), /not allowed/);
    const { url } = await intake.request("t1", "my-token");
    assert.ok(url.startsWith("https://relay.example.workers.dev/secret?r="));
    const req = JSON.parse(Buffer.from(new URL(url).searchParams.get("r") ?? "", "base64url").toString()) as { id: string; name: string; key: JsonWebKey };
    assert.equal(req.name, "my-token");
    const subtle = globalThis.crypto.subtle;
    const pub = await subtle.importKey("jwk", req.key, { name: "RSA-OAEP", hash: "SHA-256" }, false, ["wrapKey"]);
    const aes = await subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt"]);
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const sealed = await subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(req.id) }, aes, new TextEncoder().encode(" s3cret-value\n"));
    const wrapped = await subtle.wrapKey("raw", aes, pub, { name: "RSA-OAEP" });
    const b64 = (b: ArrayBuffer | Uint8Array) => Buffer.from(b instanceof Uint8Array ? b : new Uint8Array(b)).toString("base64url");
    const envelope = { id: req.id, wrapped: b64(wrapped), iv: b64(iv), data: b64(sealed) };
    assert.equal((await intake.receive({ ...envelope, id: "nope" })).ok, false);
    // The page was opened before a restart: the process after it takes the value.
    const after = new SecretIntake({ store: { async get(n) { return kept.get(n); }, async set(n, v) { kept.set(n, v); } }, relayUrl: () => undefined, onStored: (t, n) => stored.push([t, n]) });
    const accepted = await after.receive(envelope);
    assert.equal(accepted.ok, true);
    assert.ok(!JSON.stringify(accepted).includes("s3cret"));
    assert.equal(kept.get("my-token"), "s3cret-value");
    assert.deepEqual(stored, [["t1", "my-token"]]);
    assert.equal((await intake.receive(envelope)).ok, false, "one-time link");

    // Remote compute: fire the routine with a callback on the relay, then the cloud session's report becomes remote.done.
    {
      const rdir = await mkdtemp(join(tmpdir(), "rhobot-remote-"));
      const secretsKept = new Map<string, string>();
      const store = { async get(n: string) { return secretsKept.get(n); }, async set(n: string, v: string) { secretsKept.set(n, v); } };
      const fired: { url: string; auth: string; text: string }[] = [];
      const done: [string, RemoteDone][] = [];
      const cliArgs: string[][] = [];
      const remote = new RemoteTasks({
        store, relayUrl: () => "https://relay.example.workers.dev", file: join(rdir, "remote.json"), onDone: (t, d) => done.push([t, d]),
        fetch: (async (url: string, init: { headers: Record<string, string>; body: string }) => { fired.push({ url, auth: init.headers.authorization ?? "", text: (JSON.parse(init.body) as { text: string }).text }); return new Response(JSON.stringify({ type: "routine_fire", claude_code_session_id: "session_X", claude_code_session_url: "claude.ai/code/session_X" })); }) as unknown as typeof fetch,
        cli: async (args) => { cliArgs.push(args); return '{"ok":true,"session_id":"session_X"}\n'; },
      });
      await assert.rejects(remote.start("t1", "build", "run the tests"), /no cloud routine/);
      secretsKept.set(REMOTE_SECRETS.fireUrl, "https://api.anthropic.com/v1/claude_code/routines/trig_1/fire");
      secretsKept.set(REMOTE_SECRETS.token, "tok");
      const started = await remote.start("t1", "build", "run the tests");
      assert.equal(started.sessionId, "session_X");
      assert.equal(started.url, "https://claude.ai/code/session_X");
      assert.equal(fired[0]?.auth, "Bearer tok");
      const cb = /https:\/\/relay\.example\.workers\.dev\/remote\/done\?t=(rt_[0-9a-f]+)&k=([\w-]+)/.exec(fired[0]?.text ?? "");
      assert.ok(cb && fired[0]?.text.includes("run the tests"));
      assert.deepEqual(await remote.send(started.id, "also lint"), { ok: true, session_id: "session_X" });
      assert.deepEqual(cliArgs[0], ["-p", "also lint", "--cloud", "session_X", "--output-format", "json"]);
      assert.equal(new RemoteTasks({ store, relayUrl: () => undefined, file: join(rdir, "remote.json"), onDone: () => undefined }).list("t1").length, 1, "survives a restart");
      // The session's hook pushes its transcript: the fire text sets the hook up with the progress URL; lines land at `from`.
      assert.ok(fired[0]?.text.includes(`/remote/progress?t=${cb[1]}&k=${cb[2]}`) && fired[0]?.text.includes("settings.local.json"), "fire text sets up the push hook");
      assert.equal(remote.progress(`?t=${cb[1]}&k=wrong`, { from: 0, lines: [{}] }).ok, false);
      assert.equal(remote.progress(`?t=${cb[1]}&k=${cb[2]}`, { from: 0, lines: [{ type: "user" }, { type: "assistant" }] }).ok, true);
      assert.equal(remote.progress(`?t=${cb[1]}&k=${cb[2]}`, { from: 1, lines: [{ type: "assistant", n: 2 }, { type: "user", n: 3 }] }).ok, true);
      assert.deepEqual(remote.transcript(cb[1] as string), [{ type: "user" }, { type: "assistant", n: 2 }, { type: "user", n: 3 }]);
      assert.equal(remote.progress(`?t=${cb[1]}&k=${cb[2]}`, { lines: [] }).ok, false);
      assert.equal((await new RelayClient({ config: async () => undefined, onRemoteProgress: (q, b) => remote.progress(q, b) }).handle({ id: "r2", type: "remote-progress", query: "?t=nope", body: {} })).ok, false);
      assert.equal(remote.receive(`?t=${cb[1]}&k=wrong`, { ok: true, text: "x" }).ok, false);
      assert.equal(remote.receive(`?t=${cb[1]}&k=${cb[2]}`, { ok: true, text: "all green", branch: "claude/tests" }).ok, true);
      assert.deepEqual(done, [["t1", { id: started.id, title: "build", ok: true, text: "all green", branch: "claude/tests", sessionId: "session_X", url: "https://claude.ai/code/session_X" }]]);
      assert.equal(remote.receive(`?t=${cb[1]}&k=${cb[2]}`, { ok: true, text: "again" }).ok, false, "one report per task");
      assert.equal(remote.list("t1").length, 0, "a finished task is no longer in flight");
      assert.deepEqual(remote.sessions().map((s) => [s.status, s.report]), [["done", "all green"]], "but the panel keeps it with its report");
      assert.equal(new RemoteTasks({ store, relayUrl: () => undefined, file: join(rdir, "remote.json"), onDone: () => undefined }).transcript(cb[1] as string).length, 3, "the transcript survives a restart");
      assert.equal((await new RelayClient({ config: async () => undefined, onRemote: (q, b) => remote.receive(q, b) }).handle({ id: "r1", type: "remote", query: "?t=nope", body: {} })).ok, false);
      await rm(rdir, { recursive: true, force: true });
    }

    // Code tasks: a clone of the repo, a worktree per task on its own branch, the coder's commits reported as code.done; follow-ups resume.
    {
      const cdir = await mkdtemp(join(tmpdir(), "rhobot-code-"));
      const git = async (args: string[], cwd: string) => { const r = await runCommand("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], cwd); assert.equal(r.code, 0, r.output); return r.output; };
      const origin = join(cdir, "origin.git");
      const seed = join(cdir, "seed");
      await mkdir(seed, { recursive: true });
      await git(["init", "-q", "-b", "main"], seed);
      await writeFile(join(seed, "README.md"), "hi\n");
      await git(["add", "."], seed);
      await git(["commit", "-qm", "init"], seed);
      await git(["clone", "-q", "--bare", seed, origin], cdir);
      const doneCode: [string, CodeDone][] = [];
      const prompts: { prompt: string; resume?: string }[] = [];
      let release: () => void = () => undefined;
      const coder: Coder = async ({ dir, prompt, resume, readOnly, onSession, onActivity, steer }) => {
        prompts.push({ prompt, ...(resume === undefined ? {} : { resume }) });
        if (readOnly === true) return { ok: true, text: "verdict: ship" };
        onSession("sess-1");
        onActivity("Bash npm test");
        if (prompts.length === 1) await new Promise<void>((r) => { release = r; });
        const steered = steer();
        await writeFile(join(dir, `f${prompts.length}.txt`), steered ?? "x");
        await git(["add", "."], dir);
        await git(["commit", "-qm", `change ${prompts.length}`], dir);
        return { ok: true, text: `did ${prompts.length}`, costUsd: 0.5 };
      };
      const ghCalls: string[][] = [];
      const runGh: Runner = async (cmd, args, cwd) => { if (cmd !== "gh") return runCommand(cmd, args, cwd); ghCalls.push(args); return { code: 0, output: "https://github.com/acme/web/pull/7\n" }; };
      const tasks = new CodeTasks({ dir: join(cdir, "code"), run: runGh, coder, onDone: (t, d) => doneCode.push([t, d]), clone: async (_repo, path) => {
        await git(["clone", "-q", origin, path], cdir);
        // The host's own git config may sign commits: no check may reach the user's key.
        await git(["config", "commit.gpgsign", "false"], path);
      } });
      await assert.rejects(tasks.start("t1", { repo: "bad repo", title: "x", instructions: "y" }), /owner\/name/);
      const started = await tasks.start("t1", { repo: "acme/web", title: "fix", instructions: "fix the header" });
      assert.equal(started.base, "main", "the remote default branch");
      assert.equal(started.branch, `rhobot/code/${started.id}`);
      // Looked at every 5 ms, given up after 15 s: 2 s ran out when other work held the machine, and the check failed by chance.
      for (let i = 0; i < 3000 && prompts.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
      assert.ok(prompts[0]?.prompt.includes("fix the header") && prompts[0].prompt.includes("Never push"));
      assert.deepEqual(tasks.send(started.id, "also the footer"), { id: started.id, delivered: "steer" });
      assert.equal((tasks.list("t1")[0] as { activity: string[] }).activity.length, 1);
      // code_status rows stay short however long the goals and reports of finished tasks are; id gives one whole.
      const long = "g".repeat(50_000);
      const live = tasks.list("t1")[0]!;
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
      assert.ok(first?.[1].commits.includes("change 1") && first[1].diffstat.includes("f1.txt"), JSON.stringify(first?.[1]));
      assert.ok(first?.[1].text.includes("did 1") && first[1].costUsd === 0.5 && first[1].dirty === false);
      assert.ok((await readFile(join(cdir, "code", "work", started.id, "f1.txt"), "utf8")).includes("also the footer"), "steering reached the run");
      assert.equal(tasks.get(started.id)?.state, "done");
      assert.deepEqual(tasks.send(started.id, "now the sidebar"), { id: started.id, delivered: "resumed" });
      for (let i = 0; i < 3000 && doneCode.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
      assert.equal(prompts[1]?.resume, "sess-1", "a follow-up resumes the session");
      // The limit restarts with each run: a resumed session told only "2 hours after it starts" counts from its first start and quits early.
      const until = Date.parse(/stopped at (\S+)/.exec(prompts[1]?.prompt ?? "")?.[1] ?? "");
      assert.ok(until > Date.now() + 7_000_000 && until <= Date.now() + 7_200_000, "a resumed run is told its own time limit");
      assert.ok(doneCode[1]?.[1].commits.includes("change 2") && doneCode[1][1].costUsd === 1);
      // Ship: asked first; a refusal pushes nothing, an approval pushes the branch and opens the PR.
      const questions: string[] = [];
      const ask = (q: string) => { questions.push(q); return `req${questions.length}`; };
      await assert.rejects(tasks.stageShip({ id: "ct_nope", title: "t", body: "b", draft: false }, ask), /no code task/);
      assert.deepEqual(await tasks.stageShip({ id: started.id, title: "Fix header", body: "what and why", draft: true }, ask), { requestId: "req1" });
      assert.ok(questions[0]?.includes("커밋 2개") && questions[0].includes("(draft)"), questions[0]);
      const shipped: [string, CodeShipped][] = [];
      assert.equal(tasks.resolveShip("req1", false, (t, s) => shipped.push([t, s])), "t1");
      assert.equal(tasks.resolveShip("req1", true, (t, s) => shipped.push([t, s])), undefined, "one answer per request");
      assert.equal(ghCalls.length, 0);
      // The approval is bound to the commit it counted: a commit added after the question ships nothing.
      const workDir = join(cdir, "code", "work", started.id);
      await tasks.stageShip({ id: started.id, title: "Fix header", body: "what and why", draft: false }, ask);
      await writeFile(join(workDir, "late.txt"), "after the question");
      await git(["add", "."], workDir);
      await git(["commit", "-qm", "late change"], workDir);
      tasks.resolveShip("req2", true, (t, s) => shipped.push([t, s]));
      for (let i = 0; i < 3000 && shipped.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
      assert.ok(shipped[0]?.[1].ok === false && /new commits since the ship question/.test(shipped[0][1].error ?? ""), JSON.stringify(shipped[0]));
      assert.equal(ghCalls.length, 0, "no PR for an unapproved commit");
      assert.ok(!(await git(["branch", "--list", started.branch], origin)).includes(started.branch), "nothing pushed");
      shipped.length = 0;
      await tasks.stageShip({ id: started.id, title: "Fix header", body: "what and why", draft: false }, ask);
      assert.ok(questions[2]?.includes("커밋 3개"), questions[2]);
      tasks.resolveShip("req3", false, () => undefined);
      // Regression caught: the sandbox commits unsigned, and a ship pushed those commits as they were although the user's git
      // config signs every commit, so they showed as unsigned on GitHub. Signed only at the push, the shas reported, reviewed and
      // approved were not the pushed ones: they are signed when the run ends. A signer that refuses stops the ship question.
      const signer = join(cdir, "signer.sh");
      await writeFile(signer, "#!/bin/sh\ncat >/dev/null\necho refused >&2\nexit 1\n", { mode: 0o755 });
      for (const [k, v] of [["commit.gpgsign", "true"], ["gpg.format", "openpgp"], ["gpg.program", signer], ["gpg.openpgp.program", signer], ["user.signingkey", "k"], ["user.email", "t@t"]] as const) await git(["config", k, v], workDir);
      const facts = async (ref: string) => (await git(["log", "--no-show-signature", "--date=raw", "--format=%T|%an|%ae|%ad|%cn|%ce|%cd|%B", `origin/main..${ref}`], workDir));
      const unsignedHead = (await git(["rev-parse", "HEAD"], workDir)).trim();
      const before = await facts("HEAD");
      await assert.rejects(tasks.stageShip({ id: started.id, title: "Fix header", body: "what and why", draft: false }, ask), /signing commit .* failed/);
      assert.equal(questions.length, 3, "nothing unsigned is asked about");
      assert.equal((await git(["rev-parse", "HEAD"], workDir)).trim(), unsignedHead, "a failed signing leaves the branch");
      await writeFile(signer, "#!/bin/sh\ncat >/dev/null\necho '[GNUPG:] SIG_CREATED D' >&2\nprintf -- '-----BEGIN PGP SIGNATURE-----\\n\\nfake\\n-----END PGP SIGNATURE-----\\n'\n", { mode: 0o755 });
      tasks.send(started.id, "one more");
      for (let i = 0; i < 3000 && doneCode.length < 3; i++) await new Promise((r) => setTimeout(r, 5));
      const signedHead = (await git(["rev-parse", "HEAD"], workDir)).trim();
      assert.match(await git(["cat-file", "commit", signedHead], workDir), /^gpgsig /m, "signed by the time the run is reported");
      const signedDone = doneCode.pop()?.[1];
      assert.ok(signedDone?.commits.includes(signedHead.slice(0, 7)) && signedDone.text.includes(`→ ${signedHead.slice(0, 7)}`), JSON.stringify(signedDone));
      await tasks.stageShip({ id: started.id, title: "Fix header", body: "what and why", draft: false }, ask);
      tasks.resolveShip("req4", true, (t, s) => shipped.push([t, s]));
      for (let i = 0; i < 3000 && shipped.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
      const pushed = (await git(["rev-list", `main..${started.branch}`], origin)).trim().split("\n");
      assert.equal(pushed.length, 4);
      for (const sha of pushed) assert.match(await git(["cat-file", "commit", sha], origin), /^gpgsig -----BEGIN PGP SIGNATURE-----/m, "every pushed commit is signed");
      assert.equal(await facts("HEAD~1"), before, "signing keeps trees, people, dates and messages");
      assert.equal(signedHead, pushed[0], "what was reported and approved is what is pushed");
      assert.equal((await git(["status", "--porcelain"], workDir)).trim(), "");
      await git(["config", "commit.gpgsign", "false"], workDir);
      assert.deepEqual(shipped[0], ["t1", { id: started.id, repo: "acme/web", branch: started.branch, ok: true, url: "https://github.com/acme/web/pull/7" }]);
      assert.ok((await git(["branch", "--list", started.branch], origin)).includes(started.branch), "pushed to origin");
      assert.ok(ghCalls[0]?.includes("--head") && ghCalls[0].includes("main") && !ghCalls[0].includes("--draft"));
      await assert.rejects(tasks.stageShip({ id: started.id, title: "again", body: "", draft: false }, ask), /already has a pull request/);
      // Regression caught: after a direct push onto the base, the fixes made later in the same task could not be shipped.
      {
        const task = tasks.get(started.id) as { pr?: string };
        const pr = task.pr;
        task.pr = "https://github.com/acme/web/commit/abc";
        assert.deepEqual(await tasks.stageShip({ id: started.id, title: "more", body: "", draft: false, direct: true }, () => "again"), { requestId: "again" });
        assert.equal(tasks.resolveShip("again", false, () => undefined), "t1");
        if (pr !== undefined) task.pr = pr;
      }
      // Review: read-only, in the task's worktree; reported as code.done with kind review.
      const reviewed = await tasks.review("t1", { id: started.id, focus: "the header" });
      for (let i = 0; i < 3000 && doneCode.length < 3; i++) await new Promise((r) => setTimeout(r, 5));
      assert.equal(doneCode[2]?.[1].kind, "review");
      assert.equal(doneCode[2]?.[1].id, reviewed.id);
      assert.ok(doneCode[2]?.[1].text.includes("verdict") && doneCode[2][1].commits.includes("change 2"));
      assert.ok(prompts.at(-1)?.prompt.includes("cannot edit") && prompts.at(-1)?.prompt.includes("Focus: the header"));
      await assert.rejects(tasks.review("t1", { repo: "acme/web" }), /give id/);
      // Verify: only reproduces the review's findings, in a fresh worktree at the exact commit the review read.
      await assert.rejects(tasks.verify("t1", { id: started.id }), /not a review/);
      const reviewedSha = tasks.get(reviewed.id)?.sha ?? "";
      assert.match(reviewedSha, /^[0-9a-f]{40}$/);
      const verified = await tasks.verify("t1", { id: reviewed.id });
      assert.equal(verified.sha, reviewedSha);
      for (let i = 0; i < 3000 && doneCode.length < 4; i++) await new Promise((r) => setTimeout(r, 5));
      assert.equal(doneCode[3]?.[1].kind, "verify");
      assert.deepEqual(doneCode[3]?.[1].verify, { verdict: "unrecorded", reason: "no rhobot-verify block" });
      assert.ok(prompts.at(-1)?.prompt.includes("reproduce") && prompts.at(-1)?.prompt.includes("verdict: ship") && prompts.at(-1)?.prompt.includes(reviewedSha));
      assert.equal((await git(["rev-parse", "HEAD"], join(cdir, "code", "work", verified.id))).trim(), reviewedSha);
      assert.deepEqual(parseVerifyBlock('x\n```rhobot-verify\n{"results":[{"outcome":"reproduced"},{"outcome":"not_reproduced"}]}\n```'), { reproduced: 1, notReproduced: 1, notAttempted: 0 });
      assert.equal((parseVerifyBlock('```rhobot-verify\n{"results":[{}]}\n```') as { verdict?: string }).verdict, "unrecorded");
      // A restart: a task left running resumes its own session by itself, with the steering that had not reached it.
      const file = join(cdir, "code", "tasks.json");
      const saved = JSON.parse(await readFile(file, "utf8")) as { state: string; queued?: string[]; restarts?: number }[];
      saved[0]!.state = "running";
      saved[0]!.queued = ["also the logo"];
      await writeFile(file, JSON.stringify(saved));
      const after: CodeDone[] = [];
      const restarted = new CodeTasks({ dir: join(cdir, "code"), run: runCommand, coder, onDone: (_t, d) => after.push(d) });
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
      const resumed = new CodeTasks({ dir: join(cdir, "code"), run: runCommand, coder, onDone: (_t, d) => afterStop.push(d) });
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
        const running = new CodeTasks({ dir: join(cdir, "code"), run: runCommand, onDone: (_t, d) => told.push(d), coder: ({ signal }) => new Promise((_resolve, reject) => { resumes++; signal.addEventListener("abort", () => reject(new Error("aborted"))); }) });
        running.recover();
        for (let n = 0; n < 100 && resumes < i; n++) await new Promise((r) => setTimeout(r, 20));
        assert.equal(resumes, i, "a restart in good order does not count toward the cap");
        running.stopping();
        processes.push(running);
      }
      // Each still holds its run's time limit, which would keep this check alive for hours.
      for (const running of processes) running.stop(started.id);
      for (let n = 0; n < 100 && told.length < processes.length; n++) await new Promise((r) => setTimeout(r, 20));
      assert.equal(told.length, processes.length);
      // Resumed too many times in a row (a crash loop): reported interrupted once instead of resuming again.
      const looped = JSON.parse(await readFile(file, "utf8")) as { state: string; restarts?: number }[];
      looped[0]!.state = "running";
      looped[0]!.restarts = 3;
      await writeFile(file, JSON.stringify(looped));
      const after2: CodeDone[] = [];
      const restarted2 = new CodeTasks({ dir: join(cdir, "code"), run: runCommand, coder, onDone: (_t, d) => after2.push(d) });
      const promptsBefore2 = prompts.length;
      restarted2.recover();
      for (let i = 0; i < 3000 && after2.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
      assert.equal(after2[0]?.ok, false);
      assert.equal(prompts.length, promptsBefore2, "no resume past the cap");
      assert.equal(restarted2.get(started.id)?.state, "interrupted");
      // Cleanup: asked first; a refusal keeps everything, an approval removes the worktree (a shipped task's branch is on origin).
      const cleanupQs: string[] = [];
      const staged = tasks.stageCleanup({}, (q) => { cleanupQs.push(q); return `cq${cleanupQs.length}`; });
      assert.deepEqual(new Set(staged.tasks), new Set([started.id]), "only shipped or old tasks by default");
      assert.deepEqual(await tasks.resolveCleanup("cq1", false), { threadId: "t1", removed: [] });
      assert.ok(existsSync(join(cdir, "code", "work", started.id)));
      // pnpm's packages live outside the worktree (the sandbox refuses .vscode writes inside it), with the worktree's node_modules reachable from them, and go away with it.
      const cache = join(cdir, "code", "cache");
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
      // Goal loop: a judge finds the goal unmet once, so the session goes on by itself; met, code.done says so with the rounds.
      const judged: string[] = [];
      const judgedWorktrees: (string | undefined)[] = [];
      const goalDone: CodeDone[] = [];
      const goalPrompts: string[] = [];
      const goalNetworks: (string[] | undefined)[] = [];
      const goalTasks = new CodeTasks({
        dir: join(cdir, "code-goal"), run: runCommand, clone: async (_repo, path) => { await git(["clone", "-q", origin, path], cdir); },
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
      assert.ok(judgedWorktrees.every((w) => w !== undefined && /commits:/.test(w) && /diffstat:/.test(w) && /uncommitted:/.test(w)), String(judgedWorktrees[0]));
      assert.ok(/only authority/.test(goalPrompts[1] ?? "") && /narrower/.test(goalPrompts[1] ?? "") && /requirement/.test(goalPrompts[1] ?? ""), goalPrompts[1]);
      assert.deepEqual(goalNetworks, [["npm.acme.dev"], ["npm.acme.dev"]], "the repo's extra domains reach every run");
      // A follow-up after the goal was met is judged on what it asks: judged on the whole goal again, a direct answer counts as unmet and is replaced by a copy of the first report.
      const followDone: CodeDone[] = [];
      const followGoals: string[] = [];
      let followRuns = 0;
      const followTasks = new CodeTasks({
        dir: join(cdir, "code-follow"), run: runCommand, clone: async (_repo, path) => { await git(["clone", "-q", origin, path], cdir); },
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
        dir: join(cdir, "code-many"), run: runCommand, clone: async (_repo, path) => { await git(["clone", "-q", origin, path], cdir); },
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
        dir: join(cdir, `code-end-${timeoutMs ?? "long"}`), run: runCommand, clone: async (_repo, path) => { await git(["clone", "-q", origin, path], cdir); },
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
        dir: join(cdir, "code-blocked"), run: runCommand, clone: async (_repo, path) => { await git(["clone", "-q", origin, path], cdir); },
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
      // Sources: another repo the task reads (a migration's origin) is checked out inside the worktree, since the sandbox reads
      // nothing outside it and cannot clone a private repo; it stays out of git status and its path reaches the prompt.
      const migrated = await goalTasks.start("t2", { repo: "acme/web", title: "migrate", instructions: "copy the notes", sources: ["acme/old"] });
      for (let i = 0; i < 3000 && goalDone.length < 4; i++) await new Promise((r) => setTimeout(r, 5));
      const srcPath = join(cdir, "code-goal", "work", migrated.id, ".rhobot-sources", "acme__old");
      assert.equal(await readFile(join(srcPath, "README.md"), "utf8"), "hi\n", "the source is readable inside the worktree");
      assert.ok(goalPrompts.at(-1)?.includes("Read-only source repositories") && goalPrompts.at(-1)?.includes(srcPath), goalPrompts.at(-1));
      assert.equal(goalDone[3]?.dirty, false, "the source checkout is not an uncommitted change");
      await assert.rejects(goalTasks.start("t2", { repo: "acme/web", title: "x", instructions: "y", sources: ["not a repo"] }), /owner\/name/);
      assert.deepEqual(parseVerdict('ok {"met": false, "reason": "no tests"}'), { met: false, reason: "no tests" });
      assert.throws(() => parseVerdict("dunno"), /no verdict/);
      assert.deepEqual(codeToolPermission("/w", "Edit", { file_path: "/w/src/a.ts" }).behavior, "allow");
      assert.deepEqual(codeToolPermission("/w", "Write", { file_path: "/etc/x" }).behavior, "deny");
      assert.deepEqual(codeToolPermission("/w", "Edit", { file_path: "/w/.git/config" }).behavior, "deny");
      assert.deepEqual(codeToolPermission("/w", "Bash", { command: "rm -rf /", dangerouslyDisableSandbox: true }).behavior, "deny", "an unsandboxed retry is refused");
      assert.deepEqual(codeToolPermission("/w", "Bash", { command: "T=$PWD/.tools; npm install --prefix $T/pnpm pnpm > $T/npm.log 2>&1" }).behavior, "allow", "a sandboxed command the SDK would not auto-run still runs inside the sandbox");
      assert.deepEqual(coderEnv({ PATH: "/bin", HOME: "/h", LC_ALL: "C", CLAUDE_CODE_OAUTH_TOKEN: "t", CLAUDE_CODE_MESSAGING_TOKEN: "m", DATABASE_URL: "postgres://u:p@h", SENTRY_DSN: "x", NPM_TOKEN: "n", JAVA_HOME: "/j" }),
        { PATH: "/bin", HOME: "/h", LC_ALL: "C", CLAUDE_CODE_OAUTH_TOKEN: "t", JAVA_HOME: "/j" }, "code task env is an allowlist: innocuous-named credentials stay out");
      // Regression caught: a code task starts without the user's rc files, so a pnpm that only mise provides was "command not found".
      assert.equal(withShims("/usr/bin:/m/shims:/bin", "/m/shims"), "/m/shims:/usr/bin:/bin", "code task finds mise-pinned tools first");
      // Regression caught: the shims were in the child's PATH, but the system's zsh startup files set PATH anew, so the task's shell still had no pnpm.
      {
        const { execFileSync } = await import("node:child_process");
        const { taskZdotdir } = await import("../../src/code/code-tasks.ts");
        const env = { HOME: cdir, PATH: withShims("/usr/bin:/bin", "/m/sh ims"), ZDOTDIR: taskZdotdir(join(cdir, "zdotdir"), "/m/sh ims") };
        const path = execFileSync("/bin/zsh", ["-lc", 'source "$ZDOTDIR/.zshrc"; print -r -- "$PATH"'], { env, encoding: "utf8" }).trim();
        assert.equal(path.split(":")[0], "/m/sh ims", `the task's shell looks in the shims first: ${path}`);
        assert.equal(path.split(":").filter((d) => d === "/m/sh ims").length, 1, path);
      }
      for (const copy of ["~/.netrc~", "~/#.netrc#", "~/.#.netrc#", "~/.git-credentials.bak", "~/.config/git/credentials", "~/.cargo/credentials.toml"]) assert.ok(CODE_SECRET_PATHS.includes(copy), `code task sandbox hides ${copy}: a backup copy or another store must not read past the deny`);
      // Regression caught: a probe inside the sandbox could read browser and chat app profiles, CLI logins and shell histories, which a list of known stores had missed.
      const under = (path: string, dirs: readonly string[]): boolean => dirs.some((d) => path === d || path.startsWith(`${d}/`));
      for (const store of ["~/Library/Application Support/Firefox/Profiles", "~/Library/Application Support/Slack/Cookies", "~/Library/Preferences/.wrangler/config/default.toml", "~/.config/rclone/rclone.conf", "~/.config/a-cli-installed-later/token", "~/.local/share/amp/secrets.json", "~/.gemini/oauth_creds.json", "~/.claude.json", "~/.secrets.env", "~/.zsh_history"]) {
        assert.ok(under(store, CODE_SECRET_PATHS) && !under(store, CODE_TOOLCHAIN_PATHS), `code task sandbox hides ${store}`);
      }
      for (const open of ["~/.config/git/config", "~/.config/mise/config.toml", "~/.local/share/mise/shims/node", "~/.local/share/uv/python"]) assert.ok(under(open, CODE_TOOLCHAIN_PATHS), `builds still read ${open}`);
      // Regression caught: the folders above a worktree could not be listed, so bun ran with no environment and tests failed for want of PATH. Each entry must be a glob: a plain path would open rhobot's data whole.
      assert.deepEqual(listableParents("/h/App Support/rhobot/code/work/ct_1", ["/h/.config/rhobot", "/h/App Support/rhobot"]), ["/h/App Support/rhobot/code/wor[k]", "/h/App Support/rhobot/cod[e]", "/h/App Support/rhobo[t]"], "a code task lists the folders above it, and only those");
      await rm(cdir, { recursive: true, force: true });
    }

    type Listener =(event?: { data: unknown }) => void;
    const listeners = new Map<string, Listener[]>();
    const sentOnSocket: string[] = [];
    const fakeSocket = {
      readyState: 1,
      send: (data: string) => void sentOnSocket.push(data),
      close: () => undefined,
      addEventListener: (type: string, listener: Listener) => void listeners.set(type, [...(listeners.get(type) ?? []), listener]),
    };
    const fire = (type: string, data?: unknown) => { for (const l of listeners.get(type) ?? []) l(data === undefined ? undefined : { data }); };
    const relayLogs: string[] = [];
    const opened: string[] = [];
    const relayClient = new RelayClient({ config: async () => ({ url: "https://relay.example.workers.dev/", key: "K" }), connect: (u) => { opened.push(u); return fakeSocket as never; }, log: (m) => relayLogs.push(m) });
    relayClient.start();
    await until(() => opened.length === 1, "relay socket to open");
    assert.deepEqual(opened, ["wss://relay.example.workers.dev/host"]);
    fire("open");
    assert.deepEqual(JSON.parse(sentOnSocket[0] ?? ""), { type: "auth", key: "K" });
    fire("message", JSON.stringify({ type: "ready" }));
    assert.equal(relayClient.status().state, "connected");
    const callback = await relayClient.oauthCallback()("STATE1");
    assert.equal(callback.redirect, "https://relay.example.workers.dev/oauth/callback");
    fire("message", JSON.stringify({ id: "r1", type: "oauth", query: "?code=C1&state=OTHER" }));
    fire("message", JSON.stringify({ id: "r2", type: "oauth", query: "?code=C1&state=STATE1" }));
    assert.deepEqual(await callback.arrived, { code: "C1" });
    await until(() => sentOnSocket.length === 3, "relay replies");
    const replies = sentOnSocket.slice(1).map((s) => JSON.parse(s) as { id: string; ok: boolean });
    assert.deepEqual(replies.map((r) => [r.id, r.ok]).sort(), [["r1", false], ["r2", true]]);
    callback.close();
    relayClient.stop();
  }

  passed = true;
} finally {
  await finish(passed);
}
