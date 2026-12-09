// Tiny stdio MCP server for scripts/check.ts: its tools report which process answered.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "pid", version: "1.0.0" });
server.registerTool("pid", { description: "Process id of this server" }, async () => ({ content: [{ type: "text", text: String(process.pid) }] }));
server.registerTool("echo", { description: "Echo text", inputSchema: { text: z.string() } }, async ({ text }) => ({ content: [{ type: "text", text }] }));
await server.connect(new StdioServerTransport());
