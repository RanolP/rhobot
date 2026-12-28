import { z } from "zod";
import type { createMcpCli } from "../../cli/index.ts";
import type { runSandbox } from "../../sandbox/sandbox.ts";
import { def, STR, type NeutralTool } from "../../threads/tool-def.ts";
import { ToolImage, ToolParts } from "../../threads/tool-result.ts";

/** What runs the code and the command lines in it: src/sandbox/sandbox.ts, loaded at the first run, and src/cli. */
export type CodeRunHost = { cli: typeof createMcpCli; sandbox(): Promise<typeof runSandbox> };

/** Tools code_run may call: reads only (no messages, no writes, no self-deploy), so a script cannot act on the world. */
export const CODE_RUN_TOOLS: ReadonlySet<string> = new Set(["recall", "jira_search", "jira_show", "web_read", "github_read", "github_search", "github_tree", "git", "lsp"]);

/** Code mode v0: the model writes JS that calls read-only tools as `await tools.name(args)`; it runs in the sandbox (src/sandbox) with its default limits. */
export function codeRunTool(catalog: readonly NeutralTool[], { cli, sandbox }: CodeRunHost): NeutralTool {
  const allowed = catalog.filter((t) => CODE_RUN_TOOLS.has(t.name));
  const names = allowed.map((t) => `${t.name}(${Object.keys(t.shape).join(", ")})`).join("; ");
  return def("code_run", `Run JavaScript in a sandbox (QuickJS: no shell, files or network; 30s of its own running time, tool waits not counted, 2 min in all; 64MB, 50 tool calls). Regexes run slowly here: to show text around a match, find the word with matchAll and slice around m.index; a leading \`.{0,300}\` takes seconds on a long line. The code is an async function body: use \`await tools.<name>({...})\`, \`console.log\`, and \`return\` a JSON value. A tool result is text; JSON text is returned as a string, so JSON.parse it when needed. Use it to chain several reads and filter them before they reach your context. The same tools also work as a command line, \`await mcp("ls")\`, \`mcp("jira search --help")\`, \`mcp("jira search --jql 'project = X' --max 20 | grep -i bug | head 5")\` (filters: grep [-i] [-v], head, tail, wc -l, jq .path); a filtered pipe returns only what survives it. Read-only tools: ${names || "(none)"}.`, { code: STR }, async ({ code }) => {
    const run = await sandbox();
    const host: Record<string, (args: unknown) => Promise<unknown>> = {};
    const text = async (t: NeutralTool, args: unknown): Promise<string | null> => {
      const value = await t.run(args ?? {});
      if (value instanceof ToolImage) throw new Error(`${t.name} returns an image; call it directly`);
      if (value instanceof ToolParts) return value.parts.map((p) => (p.type === "text" ? p.text : "[image]")).join("\n");
      return typeof value === "string" ? value : (JSON.stringify(value) ?? null);
    };
    for (const t of allowed) host[t.name] = (args) => text(t, args);
    const commands = cli(allowed.map((t) => ({ name: t.name, description: t.description, schema: z.toJSONSchema(z.object(t.shape), { unrepresentable: "any" }), call: async (args) => (await text(t, args)) ?? "" })));
    host["mcp"] = (line) => commands(typeof line === "string" ? line : "ls");
    const result = await run(code, { tools: host });
    return result.ok ? { value: result.value, logs: result.logs, usage: result.usage } : { error: result.error, kind: result.kind, logs: result.logs, usage: result.usage };
  });
}
