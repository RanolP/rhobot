// Checks: relay. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RelayClient } from "../../src/relay/client.ts";
import { SecretIntake } from "../../src/relay/secrets.ts";
import { REMOTE_SECRETS, RemoteTasks, type RemoteDone } from "../../src/relay/remote.ts";
import { until, finish } from "../check-light.ts";

let passed = false;
try {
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
