// Checks: the hub of MCP servers and its settings. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { parseMcpServers, parseSources } from "../../src/config/settings.ts";
import { IDLE_MS, McpHub } from "../../src/mcp/hub.ts";
import type { AgentTools } from "../../src/threads/agent-thread.ts";
import { toolCatalog } from "../../src/threads/tools.ts";
import { finish, logs, until } from "../check-light.ts";

let passed = false;
try {
  // bg. Regression caught: each thread (or call) starts its own server process, an idle server is never stopped, or a stopped one is not restarted by the next call.
  let hubNow = 1_000_000;
  const hubSecrets: { [name: string]: string } = { "fx-token": "s3cret" };
  const hub = new McpHub({ secret: async (name) => hubSecrets[name], now: () => hubNow, log: (m) => logs.push(m) });
  await hub.configure({ fx: { command: process.execPath, args: [fileURLToPath(new URL("../fixtures/pid-mcp.ts", import.meta.url))], env: { TOKEN: { secret: "fx-token" } } } });
  // What sessions do with the hub (the guard, the work-only chat, the command line) is checked with the mcp tool in mcp-cli.ts.
  const threadTool = (threadId: string) => toolCatalog({ tools: {} as AgentTools, deps: { hub }, threadId }).find((t) => t.name === "mcp")!;
  const threadA = threadTool("a"), threadB = threadTool("b");
  const pidOf = async (thread: typeof threadA) => Number(await thread.run({ line: "fx pid" }));
  assert.deepEqual((await hub.listTools()).map((t) => t.name).sort(), ["fx__echo", "fx__pid"]);
  assert.deepEqual(hub.running(), ["fx"]); // listing started it once
  const [pidA, pidB] = await Promise.all([pidOf(threadA), pidOf(threadB)]);
  assert.equal(pidA, pidB);
  assert.notEqual(pidA, process.pid);
  assert.equal(await threadB.run({ line: "fx echo --text hi" }), "hi");
  await assert.rejects(hub.callTool("nope__x", {}), /unknown tool/);
  hubNow += IDLE_MS - 1;
  await hub.sweep();
  assert.deepEqual(hub.running(), ["fx"]);
  hubNow += 1;
  await hub.sweep();
  assert.deepEqual(hub.running(), []);
  await until(() => { try { process.kill(pidA, 0); return false; } catch { return true; } }, "idle server process to exit");
  assert.equal((await hub.listTools()).length, 2);
  assert.deepEqual(hub.running(), []); // the cached tool list does not wake it
  const pidAfter = await pidOf(threadB);
  assert.notEqual(pidAfter, pidA);
  assert.deepEqual(hub.running(), ["fx"]);
  // Hot reload: a changed entry stops its process, a removed one drops its tools.
  await hub.configure({});
  assert.deepEqual(hub.running(), []);
  assert.equal((await hub.listTools()).length, 0);
  await hub.stop();
  assert.equal(logs.filter((m) => m.startsWith("mcp server fx:")).length, 4); // started, stopped (idle), started, stopped (config change); expected lines
  for (let i = logs.length - 1; i >= 0; i--) if (/^mcp server(s| fx):/.test(logs[i] ?? "")) logs.splice(i, 1);
  // Settings: the .mcp.json entry format, secrets by reference only.
  assert.deepEqual(parseMcpServers("s", { a: { command: "x", args: ["1"], env: { K: { secret: "k" } } }, b: { url: "https://h/mcp", headers: { Authorization: { secret: "tok" } } } }), { a: { command: "x", args: ["1"], env: { K: { secret: "k" } } }, b: { url: "https://h/mcp", headers: { Authorization: { secret: "tok" } } } });
  assert.throws(() => parseMcpServers("s", { "a__b": { command: "x" } }), /server names/);
  assert.throws(() => parseMcpServers("s", { a: { url: "https://h", headers: { X: 5 } } }), /secret/);
  assert.throws(() => parseMcpServers("s", { a: {} }), /command/);
  // bq. Regression caught: a server without Dynamic Client Registration cannot use the public client its docs publish for Claude Code
  // (.mcp.json oauth {clientId, callbackPort}): the entry is refused, or the login registers, or listens on 8765 instead of the client's port.
  assert.deepEqual(parseMcpServers("s", { sl: { url: "https://h/mcp", oauth: { clientId: "1.2", callbackPort: 3118 } } }), { sl: { url: "https://h/mcp", oauth: { clientId: "1.2", callbackPort: 3118 } } });
  assert.throws(() => parseMcpServers("s", { sl: { url: "https://h/mcp", oauth: { clientId: "1.2", port: 1 } } }), /only clientId and callbackPort/);
  {
    const free = await new Promise<number>((resolve) => { const s = createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as AddressInfo).port; s.close(() => resolve(p)); }); });
    const secrets = new Map<string, string>();
    const store = { get: async (n: string) => secrets.get(n), set: async (n: string, v: string) => void secrets.set(n, v) };
    const fake = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const j = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
      if (url === "https://pub.test/.well-known/oauth-protected-resource/mcp") return j({ resource: "https://pub.test/mcp", authorization_servers: ["https://pub.test"] });
      if (url === "https://pub.test/.well-known/oauth-authorization-server") return j({ authorization_endpoint: "https://pub.test/authorize", token_endpoint: "https://pub.test/token" });
      if (url === "https://pub.test/token") {
        const form = new URLSearchParams(String(init?.body ?? ""));
        assert.equal(form.get("client_id"), "1.2");
        assert.equal(form.get("client_secret"), null);
        return j({ access_token: "xoxp", refresh_token: "r" });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    const hubFor = new McpHub({ secret: async () => undefined, store, fetch: fake, log: () => undefined });
    await hubFor.configure({ sl: { url: "https://pub.test/mcp", oauth: { clientId: "1.2", callbackPort: free } } });
    let redirectSeen = "";
    const creds = await hubFor.oauth("sl")!.login({ force: true, openBrowser: async (href) => {
      const u = new URL(href);
      assert.equal(u.searchParams.get("client_id"), "1.2");
      redirectSeen = u.searchParams.get("redirect_uri") ?? "";
      const cb = new URL(redirectSeen);
      cb.hostname = "127.0.0.1";
      cb.searchParams.set("code", "c");
      cb.searchParams.set("state", u.searchParams.get("state") as string);
      await (await globalThis.fetch(cb)).text();
    } });
    assert.equal(redirectSeen, `http://localhost:${free}/callback`);
    assert.equal(creds.access_token, "xoxp");
  }
  assert.deepEqual(parseSources("s", { files: [{ path: "/a", recursive: true }], watch: [{ url: "https://h/f", kind: "rss", everyMin: 5 }] }), { files: [{ path: "/a", recursive: true }], watch: [{ url: "https://h/f", kind: "rss", everyMin: 5 }] });
  assert.throws(() => parseSources("s", { watch: [{ url: "https://h", kind: "x", everyMin: 5 }] }), /kind/);
  assert.throws(() => parseSources("s", { files: [{ path: "rel" }] }), /absolute/);
  passed = true;
} finally {
  await finish(passed);
}
