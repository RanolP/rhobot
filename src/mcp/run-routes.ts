import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { toolResult } from "../threads/tool-result.ts";
import type { NeutralTool } from "../threads/tool-def.ts";

/**
 * A local Streamable HTTP MCP server with one short-lived route per agent run (/run/<48 hex>/mcp, the token is the only
 * credential), serving that run's tools. The Claude SDK keeps an HTTP server's tools deferred behind ToolSearch while it
 * loads an in-process server's tools in full every turn, so rhobot's rarely used tools go through here.
 */
export type RunRoutes = {
  /** Serves tools until the returned close(); config is the SDK's mcpServers entry. */
  open(tools: readonly NeutralTool[]): { config: { type: "http"; url: string }; close(): void };
  close(): Promise<void>;
};

const ALIVE_TIMES = 25;

/** aliveMs: how often a call still running tells its client so. */
export async function serveRunRoutes(name: string, aliveMs = 60_000): Promise<RunRoutes> {
  const routes = new Map<string, readonly NeutralTool[]>();
  const http = createServer((req: IncomingMessage, res: ServerResponse) => {
    const match = /^\/run\/([0-9a-f]{48})\/mcp$/.exec(req.url ?? "");
    const tools = match?.[1] === undefined ? undefined : routes.get(match[1]);
    // DNS rebinding: only a request addressed to the loopback literal itself is served.
    if (tools === undefined || !/^127\.0\.0\.1:\d+$/.test(req.headers.host ?? "")) {
      res.writeHead(404).end();
      return;
    }
    const server = new Server({ name, version: "1.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: z.toJSONSchema(z.object(t.shape)) as { type: "object"; [key: string]: unknown } })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const tool = tools.find((t) => t.name === request.params.name);
      if (tool === undefined) return { isError: true, content: [{ type: "text" as const, text: `unknown tool ${request.params.name}` }] };
      // The client gives up on a call that is silent for five minutes: one that takes longer says that it is still at work.
      // It says so for half an hour at most, so that a call that hangs is still given up.
      const progressToken = request.params._meta?.progressToken;
      let progress = 0;
      const alive = progressToken === undefined ? undefined : setInterval(() => {
        if (++progress >= ALIVE_TIMES) clearInterval(alive);
        void extra.sendNotification({ method: "notifications/progress", params: { progressToken, progress } }).catch(() => {});
      }, aliveMs);
      return toolResult(() => tool.run(request.params.arguments ?? {})).finally(() => clearInterval(alive));
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => void transport.close().catch(() => {}));
    // Arguments are checked by each tool's own zod schema (tools.ts def), as in the in-process server.
    server.connect(transport).then(() => transport.handleRequest(req, res)).catch((error: unknown) => {
      console.warn(`${name} route failed: ${error instanceof Error ? error.message : String(error)}`);
      if (!res.headersSent) res.writeHead(500).end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(0, "127.0.0.1", () => { http.off("error", reject); resolve(); });
  });
  http.on("error", (error) => console.warn(`${name} server error: ${error.message}`));
  const { port } = http.address() as AddressInfo;
  return {
    open(tools) {
      const token = randomBytes(24).toString("hex");
      routes.set(token, tools);
      return { config: { type: "http", url: `http://127.0.0.1:${port}/run/${token}/mcp` }, close: () => void routes.delete(token) };
    },
    close: () => new Promise<void>((resolve) => { http.close(() => resolve()); http.closeAllConnections(); }),
  };
}
