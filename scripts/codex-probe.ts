// Live probe of the official Codex TypeScript SDK (@openai/codex-sdk): does a thread see an MCP server we attach through
// config overrides, and does resumeThread keep the conversation? Uses the Codex login of the machine (CODEX_HOME or ~/.codex).
// Setup once: pnpm add -D @openai/codex-sdk
// Run: node scripts/codex-probe.ts
// Prints each step as JSON so the result can be pasted back as is. Nothing is written outside a temp directory.
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { Codex } from "@openai/codex-sdk";

const log = (step: string, value: unknown) => console.log(JSON.stringify({ step, value }, null, 2));

// 1. A tiny MCP server on 127.0.0.1 with a random bearer token, standing in for rhobot's hub.
const token = randomBytes(16).toString("hex");
const nonce = randomBytes(4).toString("hex");
const http = createServer(async (req, res) => {
  if (req.headers.authorization !== `Bearer ${token}`) {
    res.writeHead(401).end();
    return;
  }
  const server = new Server({ name: "probe", version: "1.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [{ name: "probe_ping", description: "Returns the probe token. Call it when asked for the probe value.", inputSchema: { type: "object", properties: {} } }],
  }));
  server.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: "text", text: `probe-${nonce}` }] }));
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => void transport.close());
  await server.connect(transport);
  await transport.handleRequest(req, res);
});
await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
const { port } = http.address() as AddressInfo;
const url = `http://127.0.0.1:${port}/mcp`;
log("mcp-server", { url, expectedValue: `probe-${nonce}` });

// 2. Attach it through config overrides (raw TOML). The header is read from an env var, so the token never sits in the TOML.
// Key names follow the Codex config reference (mcp_servers.<name>.url, .http_headers); the SDK's exact override channel is what this probe checks.
const headerEnv = "CODEX_PROBE_TOKEN";
process.env[headerEnv] = `Bearer ${token}`;
const overrides = [
  `mcp_servers.probe.url = "${url}"`,
  `mcp_servers.probe.env_http_headers = { Authorization = "${headerEnv}" }`,
];

const workdir = await mkdtemp(join(tmpdir(), "codex-probe-"));
const codex = new Codex({ configOverrides: overrides } as ConstructorParameters<typeof Codex>[0]);
const thread = codex.startThread({ workingDirectory: workdir, skipGitRepoCheck: true, sandboxMode: "read-only" } as Parameters<Codex["startThread"]>[0]);

try {
  // 3. First turn: must call probe_ping and report its value.
  const first = await thread.run("Call the probe_ping tool and reply with exactly its output, nothing else.");
  log("turn-1", { threadId: thread.id, finalResponse: first.finalResponse, items: first.items });
  log("turn-1-check", { mcpWorked: String(first.finalResponse).includes(`probe-${nonce}`) });

  // 4. Resume by id in a fresh Thread object: does the conversation carry over?
  const resumed = codex.resumeThread(thread.id ?? "");
  const second = await resumed.run("What exact value did the tool return a moment ago? Reply with that value only.");
  log("turn-2-resumed", { finalResponse: second.finalResponse });
  log("turn-2-check", { resumeWorked: String(second.finalResponse).includes(`probe-${nonce}`) });
} catch (error) {
  log("error", { message: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack : undefined });
} finally {
  http.close();
}
