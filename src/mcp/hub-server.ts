import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { McpHub } from "./hub.ts";

/** The name every agent session sees; its tools are mcp__rhobot-hub__<server>__<tool>. */
export const HUB_SERVER = "rhobot-hub";

/**
 * Exposes the hub as a local Streamable HTTP MCP server on 127.0.0.1 (random port, random bearer token), stateless:
 * every request gets its own protocol server, so any number of agent sessions share the hub's connections.
 * HTTP rather than in-process because the SDK's in-process servers need their tools as zod shapes up front, while the hub
 * relays other servers' JSON schemas as they are.
 */
export async function serveHub(hub: McpHub): Promise<{ config: { type: "http"; url: string; headers: Record<string, string> }; close(): Promise<void> }> {
  const token = randomBytes(24).toString("hex");
  const expected = Buffer.from(`Bearer ${token}`);
  const authorized = (req: IncomingMessage) => {
    const got = Buffer.from(req.headers.authorization ?? "");
    return got.length === expected.length && timingSafeEqual(got, expected);
  };
  const http = createServer(async (req, res) => {
    if (!authorized(req)) {
      res.writeHead(401).end();
      return;
    }
    const server = new Server({ name: HUB_SERVER, version: "1.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: await hub.listTools() }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      try {
        return (await hub.callTool(request.params.name, request.params.arguments)) as { content: [] };
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
      }
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => void transport.close());
    await server.connect(transport);
    await transport.handleRequest(req, res);
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const { port } = http.address() as AddressInfo;
  return {
    config: { type: "http", url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: `Bearer ${token}` } },
    close: () => new Promise<void>((resolve) => { http.close(() => resolve()); http.closeAllConnections(); }),
  };
}
