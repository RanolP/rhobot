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
/** A thread-bound check on a hub call: the refusal text, or undefined to let it run. */
export type HubCheck = (name: string, args: unknown) => Promise<string | undefined>;
/** A credential bound to one run: its calls pass check first. release() revokes it. */
export type HubBinding = { authorization: string; release(): void };

/** Which hub tools a credential may see and call (by hub tool name, <server>__<tool>); absent means all. */
export type HubVisible = (name: string) => boolean;
type HubConfig = { type: "http"; url: string; headers: Record<string, string> };

export async function serveHub(hub: McpHub): Promise<{ config: HubConfig; bind(check: HubCheck, visible?: HubVisible): HubBinding; scoped(visible: HubVisible): HubConfig; close(): Promise<void> }> {
  const token = randomBytes(24).toString("hex");
  const expected = Buffer.from(`Bearer ${token}`);
  // Sessions without a hook of their own (Codex) get a per-run credential, so the server runs that run's guard itself.
  // A scoped credential (a work-only chat) lists only the tools it may use, so the others' names never reach the session.
  type Grant = { check?: HubCheck; visible?: HubVisible };
  const bound = new Map<string, Grant>();
  const access = (req: IncomingMessage): Grant | undefined => {
    const header = req.headers.authorization ?? "";
    const got = Buffer.from(header);
    if (got.length === expected.length && timingSafeEqual(got, expected)) return {};
    return bound.get(header);
  };
  const http = createServer(async (req, res) => {
    const granted = access(req);
    if (granted === undefined) {
      res.writeHead(401).end();
      return;
    }
    const server = new Server({ name: HUB_SERVER, version: "1.0.0" }, { capabilities: { tools: {} } });
    const visible = granted.visible;
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const tools = await hub.listTools();
      return { tools: visible === undefined ? tools : tools.filter((t) => visible(t.name)) };
    });
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      try {
        if (visible !== undefined && !visible(request.params.name)) return { isError: true, content: [{ type: "text", text: `unknown tool: ${request.params.name}` }] };
        const refusal = await granted.check?.(request.params.name, request.params.arguments);
        if (refusal !== undefined) return { isError: true, content: [{ type: "text", text: refusal }] };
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
    bind(check, visible) {
      const authorization = `Bearer ${randomBytes(24).toString("hex")}`;
      bound.set(authorization, { check, ...(visible === undefined ? {} : { visible }) });
      return { authorization, release: () => void bound.delete(authorization) };
    },
    scoped(visible) {
      const authorization = `Bearer ${randomBytes(24).toString("hex")}`;
      bound.set(authorization, { visible });
      return { type: "http", url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: authorization } };
    },
    close: () => new Promise<void>((resolve) => { http.close(() => resolve()); http.closeAllConnections(); }),
  };
}
