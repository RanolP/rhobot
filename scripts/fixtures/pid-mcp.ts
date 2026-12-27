// Tiny stdio MCP server for scripts/checks/mcp-hub.ts: its tools report which process answered. Written on the bare protocol
// (a JSON-RPC message a line): the hub's side is what is checked, and loading the SDK here took most of that check.
import { createInterface } from "node:readline";

type Message = { id?: number; method: string; params?: { protocolVersion?: string; name?: string; arguments?: { text?: string } } };
const tools = [
  { name: "pid", description: "Process id of this server", inputSchema: { type: "object" } },
  { name: "echo", description: "Echo text", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
];
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line) as Message;
  if (id === undefined) continue; // a notification
  const answer = (body: object) => console.log(JSON.stringify({ jsonrpc: "2.0", id, ...body }));
  if (method === "initialize") answer({ result: { protocolVersion: params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "pid", version: "1.0.0" } } });
  else if (method === "tools/list") answer({ result: { tools } });
  else if (method === "tools/call") answer({ result: { content: [{ type: "text", text: params?.name === "pid" ? String(process.pid) : params?.arguments?.text }] } });
  else answer({ error: { code: -32601, message: `no method ${method}` } });
}
