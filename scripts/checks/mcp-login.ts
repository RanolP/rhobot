// Checks: an MCP server that needs a login (OAuth): its token, one refresh, and the version it negotiated. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { parseMcpServers } from "../../src/config/settings.ts";
import { McpHub } from "../../src/mcp/hub.ts";
import { finish } from "../check-light.ts";

let passed = false;
try {
  // bk2. Regression caught: an oauth: true HTTP MCP server (Parallel search) is opened without a login and fails opaquely, never sends the stored Bearer token, or a 401 is not answered by exactly one refresh and retry with the new token.
  {
    const secrets = new Map<string, string>();
    const store = { get: async (n: string) => secrets.get(n), set: async (n: string, v: string) => void secrets.set(n, v) };
    const clock = 1_000_000_000_000;
    let accepted = "tok1";
    let tokenCalls = 0;
    const seen: { method: string; auth: string | null }[] = [];
    const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
    const fake = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === "https://as.test/token") {
        tokenCalls++;
        assert.equal(new URLSearchParams(String(init?.body)).get("refresh_token"), "ref1");
        accepted = "tok2";
        return json({ access_token: "tok2", refresh_token: "ref1", expires_in: 3600 });
      }
      assert.equal(url, "https://search.test/mcp");
      if (init?.method !== "POST") return new Response("", { status: 405 });
      const auth = new Headers(init.headers).get("authorization");
      const rpc = JSON.parse(String(init.body));
      seen.push({ method: rpc.method, auth });
      if (auth !== `Bearer ${accepted}`) return new Response("nope", { status: 401 });
      if (rpc.method === "initialize") return json({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: rpc.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } } });
      if (rpc.method === "tools/list") return json({ jsonrpc: "2.0", id: rpc.id, result: { tools: [{ name: "web_search", inputSchema: { type: "object" } }] } });
      if (rpc.method === "tools/call") return json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "found" }] } });
      return new Response("", { status: 202 });
    }) as typeof fetch;
    const hubLogs: string[] = [];
    const loginHub = new McpHub({ secret: async () => undefined, store, fetch: fake, now: () => clock, log: (m) => hubLogs.push(m) });
    await loginHub.configure({ search: { url: "https://search.test/mcp", oauth: true } });
    // (a) no login: the failure names the way out and nothing reaches the server.
    assert.deepEqual(await loginHub.listTools(), []);
    // Regression caught: a server nobody logged in to was logged as a failure at every listing, until the pile woke a thread (drive.stress).
    assert.deepEqual(hubLogs.filter((m) => m.includes("cannot list tools")), []);
    const failedRow = (await loginHub.status())[0];
    assert.equal(failedRow?.state, "failed");
    assert.match(failedRow?.lastError ?? "", /log in from the control panel \(MCP section\)/);
    assert.equal(failedRow?.auth, "not-logged-in");
    assert.equal(seen.length, 0);
    // (b) after login the tools/list request carries the stored token.
    secrets.set("mcp-oauth:search", JSON.stringify({ client_id: "cid", endpoints: { register: "https://as.test/register", authorize: "https://as.test/authorize", token: "https://as.test/token" }, access_token: "tok1", refresh_token: "ref1", expires_in: 3600, obtained_at: clock / 1000 }));
    await loginHub.loggedIn("search");
    assert.deepEqual((await loginHub.listTools()).map((t) => t.name), ["search__web_search"]);
    assert.equal(seen.find((s) => s.method === "tools/list")?.auth, "Bearer tok1");
    assert.equal(tokenCalls, 0);
    // (c) the token is revoked server-side: one refresh, and the retry carries the new token.
    accepted = "revoked";
    const callsBefore = seen.length;
    const result = (await loginHub.callTool("search__web_search", {})) as { content: { text: string }[] };
    assert.equal(result.content[0]?.text, "found");
    assert.equal(tokenCalls, 1);
    const afterRevoke = seen.slice(callsBefore).filter((s) => s.method === "tools/call");
    assert.deepEqual(afterRevoke.map((s) => s.auth), ["Bearer tok1", "Bearer tok2"]);
    await loginHub.stop();
    // A server that is logged in and still cannot be listed stays a logged failure.
    const downLogs: string[] = [];
    const downHub = new McpHub({ secret: async () => undefined, store, fetch: (async () => { throw new Error("server down"); }) as typeof fetch, now: () => clock, log: (m) => downLogs.push(m) });
    await downHub.configure({ search: { url: "https://search.test/mcp", oauth: true } });
    assert.deepEqual(await downHub.listTools(), []);
    assert.ok(downLogs.some((m) => /search: cannot list tools: .*server down/.test(m)), downLogs.join("\n"));
    await downHub.stop();
    // (d) settings accept oauth: true and reject anything else.
    assert.deepEqual(parseMcpServers("s", { p: { url: "https://search.test/mcp", oauth: true } }), { p: { url: "https://search.test/mcp", oauth: true } });
    assert.throws(() => parseMcpServers("s", { p: { url: "https://search.test/mcp", oauth: "yes" } }), /oauth/);
  }

  // bk3. Regression caught: with the confirmation gate on, the hub stamped the stateless (Google) protocol version into every server's tools/call _meta
  // while the header kept the negotiated one, so a strict server (Executor) refused every call ("MCP-Protocol-Version header does not match").
  {
    const { ElicitGate } = await import("../../src/mcp/elicit.ts");
    const clock = 1_000_000_000_000;
    const secrets = new Map<string, string>([["mcp-oauth:ex", JSON.stringify({ client_id: "cid", endpoints: { register: "https://as.test/register", authorize: "https://as.test/authorize", token: "https://as.test/token" }, access_token: "tok", refresh_token: "ref", expires_in: 3600, obtained_at: clock / 1000 })]]);
    const store = { get: async (n: string) => secrets.get(n), set: async (n: string, v: string) => void secrets.set(n, v) };
    const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
    const strict = (async (_input: string | URL | Request, init?: RequestInit) => {
      if (init?.method !== "POST") return new Response("", { status: 405 });
      const rpc = JSON.parse(String(init.body));
      if (rpc.method === "initialize") return json({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: rpc.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "strict", version: "1" } } });
      if (rpc.method === "tools/list") return json({ jsonrpc: "2.0", id: rpc.id, result: { tools: [{ name: "web_search", inputSchema: { type: "object" } }] } });
      if (rpc.method === "tools/call") {
        const metaVersion = rpc.params?._meta?.["io.modelcontextprotocol/protocolVersion"];
        if (metaVersion !== undefined && metaVersion !== new Headers(init.headers).get("mcp-protocol-version")) return json({ jsonrpc: "2.0", id: rpc.id, error: { code: -32020, message: "MCP-Protocol-Version header does not match request metadata" } });
        return json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "found" }] } });
      }
      return new Response("", { status: 202 });
    }) as typeof fetch;
    const gatedHub = new McpHub({ secret: async () => undefined, store, fetch: strict, now: () => clock, log: () => undefined, gate: new ElicitGate() });
    await gatedHub.configure({ ex: { url: "https://executor.test/mcp", oauth: true } });
    const found = (await gatedHub.callTool("ex__web_search", {})) as { content: { text: string }[] };
    assert.equal(found.content[0]?.text, "found");
    await gatedHub.stop();
  }
  passed = true;
} finally {
  await finish(passed);
}
