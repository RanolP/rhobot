/** Computer use on this Mac through the user's CuaDriver (trycua cua-driver): a fixed binary spoken to over MCP stdio. Its `mcp` command proxies to the daemon inside CuaDriver.app, so the Screen Recording and Accessibility grants are the app's own, and it drives apps in the background without moving the user's cursor. The command is fixed here, not taken from the caller, so this is not a way to run arbitrary programs. */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

export const CUA_DRIVER = "/Applications/CuaDriver.app/Contents/MacOS/cua-driver";

type Part = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

let client: Promise<Client> | undefined;

function connect(): Promise<Client> {
  client ??= (async () => {
    const c = new Client({ name: "rhobot", version: "1" });
    const transport = new StdioClientTransport({ command: CUA_DRIVER, args: ["mcp"], stderr: "ignore" });
    transport.onclose = () => {
      client = undefined;
    };
    await c.connect(transport);
    return c;
  })().catch((e: unknown) => {
    client = undefined;
    throw new Error(`could not start CuaDriver (${CUA_DRIVER} mcp): ${e instanceof Error ? e.message : String(e)}`);
  });
  return client;
}

/** One-line signatures of CuaDriver's tools, for the caller to pick from. */
export async function cuaTools(): Promise<string> {
  const { tools } = await (await connect()).listTools();
  return tools
    .map((t) => {
      const props = Object.keys((t.inputSchema as { properties?: Record<string, unknown> }).properties ?? {});
      return `${t.name}(${props.join(", ")}): ${(t.description ?? "").split("\n")[0]}`;
    })
    .join("\n");
}

/** Pure: MCP content blocks → text and image parts; other kinds become a short text note. */
export function toParts(content: unknown): Part[] {
  if (!Array.isArray(content)) return [{ type: "text", text: JSON.stringify(content) }];
  return content.map((b: Record<string, unknown>): Part => {
    if (b["type"] === "text") return { type: "text", text: String(b["text"] ?? "") };
    if (b["type"] === "image" && typeof b["data"] === "string") return { type: "image", data: b["data"], mimeType: String(b["mimeType"] ?? "image/png") };
    return { type: "text", text: `[${String(b["type"])} block]` };
  });
}

const STRUCTURED_MAX = 8000;

/** Pure: content blocks plus structuredContent. CuaDriver puts ids the next call needs (a bound browser's tab_id, target ids) only in structuredContent, so it is passed on as JSON text; too large, only its keys. */
export function resultParts(content: unknown, structured: unknown): Part[] {
  const parts = toParts(content);
  if (structured === undefined || structured === null) return parts;
  const json = JSON.stringify(structured);
  const text = json.length <= STRUCTURED_MAX ? json : `{keys: ${typeof structured === "object" ? Object.keys(structured).join(", ") : typeof structured}} (${json.length} chars, omitted)`;
  return [...parts, { type: "text", text: `structuredContent: ${text}` }];
}

export async function cuaCall(tool: string, args: Record<string, unknown>): Promise<{ parts: Part[]; isError: boolean }> {
  const res = await (await connect()).callTool({ name: tool, arguments: args }, undefined, { timeout: 110_000 });
  return { parts: resultParts(res.content, res.structuredContent), isError: res.isError === true };
}
