import { z } from "zod";
import type { createMcpCli } from "../../cli/index.ts";
import type * as Unzip from "../../mcp/drive-unzip.ts";
import { def, STR, type NeutralTool } from "../../threads/tool-def.ts";
import { ToolImage, ToolParts } from "../../threads/tool-result.ts";

/** The connected servers (src/mcp/hub.ts); a tool is named <server>__<tool>. */
export type Servers = {
  serverNames(): readonly string[];
  listTools(): Promise<readonly { name: string; description?: string | undefined; inputSchema: object }[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
};
export type McpRun = {
  /** The command line (src/cli). */
  cli: typeof createMcpCli;
  /** Whether this chat may know of a server's tool. */
  visible(name: string): boolean;
  /** Why this call may not go out; undefined when it may. The one way in, so no backend goes around it. */
  refusal(name: string, args: Record<string, unknown>): Promise<string | undefined>;
  /** rhobot's own tools that are commands here too (ownDirectory). */
  own: readonly NeutralTool[];
};

/**
 * rhobot's own tool families that `mcp` shows as directories beside the servers (jira_search is `jira search`). Tools that
 * speak to the user stay out: the turn's Stop hook knows them by their own names. code_run is no code task.
 */
export const ownDirectory = (name: string): string | undefined => (name === "code_run" ? undefined : /^(jira|github|browser|code)_/.exec(name)?.[1]);

/**
 * Every connected MCP server as one command line (after openai/mcpfs): the session carries this one definition instead of
 * a name per remote tool, and learns a tool through ls, search and --help when it needs it. What a chat may not see
 * stays out of the definition too, by name.
 */
export function mcpTool(hub: Servers, { cli, visible, refusal, own }: McpRun): NeutralTool[] {
  const servers = hub.serverNames().filter((s) => visible(`${s}__`));
  if (servers.length === 0) return [];
  return [def("mcp", `The connected MCP servers as one command line: servers are directories, their tools are commands. Servers: ${servers.join(", ")}. line: \`ls\` (servers), \`ls <server>\` (its tools), \`grep [-i] <pattern>\` or \`search <words>\` (tools of every server, by name and description), \`<server> <tool> --help\` (its options), \`<server> <tool> --option value | grep -i x | head 5\` (run it; filters: grep [-i] [-v], head, tail, wc -l, jq .path cut the result before you read it). input: the arguments as a JSON object instead of --options, for nested or long values. Skills and notes write a tool as <server>__<tool>; that form works as it is. rhobot's own jira_, github_, browser_ and code_ tools are directories here too (jira_search = \`jira search\`). Read --help before the first use of a tool.`, { line: STR, input: z.record(z.string(), z.unknown()).optional() }, async ({ line, input }) => {
    const images: { type: "image"; data: string; mimeType: string }[] = [];
    const call = async (name: string, args: Record<string, unknown>): Promise<string> => {
      const why = await refusal(name, args);
      if (why !== undefined) throw new Error(why);
      const result = (await hub.callTool(name, args)) as { content?: { type: string; text?: string; data?: string; mimeType?: string }[]; structuredContent?: unknown; isError?: boolean };
      const text = (result.content ?? []).flatMap((c) => {
        if (c.type === "text") return [c.text ?? ""];
        if (c.type !== "image" || c.data === undefined) return [JSON.stringify(c)];
        images.push({ type: "image", data: c.data, mimeType: c.mimeType ?? "image/png" });
        return [];
      }).join("\n");
      if (result.isError === true) throw new Error(text || `${name} failed`);
      return text === "" && images.length === 0 && result.structuredContent !== undefined ? JSON.stringify(result.structuredContent) : text;
    };
    const tools = (await hub.listTools()).filter((t) => visible(t.name));
    const callOwn = async (t: NeutralTool, args: Record<string, unknown>): Promise<string> => {
      const value = await t.run(args);
      const parts = value instanceof ToolParts ? value.parts : value instanceof ToolImage ? [{ type: "image" as const, data: value.data, mimeType: value.mimeType }] : [{ type: "text" as const, text: typeof value === "string" ? value : (JSON.stringify(value) ?? "") }];
      return parts.flatMap((p) => (p.type === "text" ? [p.text] : (images.push(p), []))).join("\n");
    };
    const text = await cli([
      ...tools.map((t) => ({ name: t.name, description: t.description ?? "", schema: t.inputSchema as Record<string, unknown>, call: (args: Record<string, unknown>) => call(t.name, args) })),
      ...own.map((t) => ({ name: t.name.replace("_", "__"), description: t.description, schema: z.toJSONSchema(z.object(t.shape), { unrepresentable: "any" }) as Record<string, unknown>, call: (args: Record<string, unknown>) => callOwn(t, args) })),
    ], [...new Set([...servers, ...own.map((t) => ownDirectory(t.name) as string)])])(line, input);
    return images.length === 0 ? text : new ToolParts([...(text === "" ? [] : [{ type: "text" as const, text }]), ...images]);
  })];
}

/** Moves bytes between two calls of the Drive server without the model seeing them (src/mcp/drive-unzip.ts). */
export function driveUnzipTool(hub: Pick<Servers, "callTool">, load: () => Promise<Pick<typeof Unzip, "driveUnzip">>): NeutralTool {
  return def("drive_unzip", "Unzip a .zip file in Google Drive into a new Drive folder, without the bytes passing through your context (a base64 download of a large zip would fill it). file_id: the zip; parent_id: where the new folder goes; folder_title: its name (default: the zip's name without Drive's \"-20261212T084849Z-1-001\" download suffix). A single top folder inside the zip is flattened. Files keep their names inside the zip; rename them afterwards with update_file if needed. The zip is left in place. Returns the folder id, counts, and any files that failed to upload.", { file_id: STR, parent_id: STR, folder_title: STR.optional() }, async ({ file_id, parent_id, folder_title }) => {
    const { driveUnzip } = await load();
    return driveUnzip((name, args) => hub.callTool(name, args), { fileId: file_id, parentId: parent_id, ...(folder_title === undefined ? {} : { folderTitle: folder_title }) });
  });
}
