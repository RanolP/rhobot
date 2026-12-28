// Checks: code_run's allowlist and the calls it chains (its sandbox: scripts/checks/sandbox.ts). Run alone: node src/tools/code-run/code-run.check.ts.
import assert from "node:assert/strict";
import { finish } from "../../../scripts/check-light.ts";
import { ToolImage, ToolParts } from "../../threads/tool-result.ts";
import { CODE_RUN_TOOLS, codeRunTool, type CodeRunHost } from "./index.ts";

let passed = false;
try {
  // Regression caught: code_run reaches a tool outside its read-only allowlist, or stops chaining tool calls.
  assert.ok(CODE_RUN_TOOLS.has("git") && !CODE_RUN_TOOLS.has("send_message") && !CODE_RUN_TOOLS.has("memory_write"));
  const results: Record<string, unknown> = { recall: "alpha", jira_search: { total: 2 }, web_read: new ToolImage("AA", "image/png"), github_read: new ToolParts([{ type: "text", text: "a" }, { type: "image", data: "AA", mimeType: "image/png" }]) };
  const catalog = [...Object.keys(results), "send_message", "memory_write"].map((name) => ({ name, description: name, shape: {}, run: async () => results[name] ?? "sent" }));
  // Stands in for the sandbox: the code is a tool's name (or a command line for mcp), and its result is the value.
  let offered: string[] = [];
  const sandbox: CodeRunHost["sandbox"] = async () => async (code, options) => {
    const tools = options?.tools ?? {};
    offered = Object.keys(tools);
    const usage = { calls: 1 } as never;
    try {
      const [name = "", line] = code.split(" ");
      return { ok: true, value: await tools[name]!(line), logs: ["log"], usage };
    } catch (error) {
      return { ok: false, kind: "error", error: (error as Error).message, logs: [], usage };
    }
  };
  const cli: CodeRunHost["cli"] = (list) => async (line) => (line === "ls" ? list.map((t) => t.name).join() : list.find((t) => t.name === line)!.call({}));
  const tool = codeRunTool(catalog, { cli, sandbox });
  const run = async (code: string) => tool.run({ code });
  assert.match(tool.description, /Read-only tools: recall\(\); jira_search\(\); web_read\(\); github_read\(\)\.$/);
  assert.deepEqual(await run("recall"), { value: "alpha", logs: ["log"], usage: { calls: 1 } });
  assert.deepEqual(offered, ["recall", "jira_search", "web_read", "github_read", "mcp"]);
  const value = async (code: string) => (await run(code) as { value: unknown }).value;
  assert.deepEqual([await value("jira_search"), await value("github_read"), await value("mcp ls"), await value("mcp"), await value("mcp recall")], ['{"total":2}', "a\n[image]", "recall,jira_search,web_read,github_read", "recall,jira_search,web_read,github_read", "alpha"]);
  assert.deepEqual(await run("web_read"), { error: "web_read returns an image; call it directly", kind: "error", logs: [], usage: { calls: 1 } });
  passed = true;
} finally {
  await finish(passed);
}
