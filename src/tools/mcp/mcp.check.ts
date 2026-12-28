// Checks: the mcp tool, every connected server behind one definition (its command line: src/cli). Run alone: node src/tools/mcp/mcp.check.ts.
import assert from "node:assert/strict";
import { finish } from "../../../scripts/check-light.ts";
import { ToolImage } from "../../threads/tool-result.ts";
import { driveUnzipTool, mcpTool, ownDirectory, type McpRun } from "./index.ts";

let passed = false;
try {
  // Regression caught: each remote tool put its own name in every session's tool list; a work-only chat read the personal
  // servers' names or called them; a destructive call typed as a command line went around the intent guard.
  const calls: unknown[] = [];
  const hub = {
    serverNames: () => ["executor", "fastmail"],
    listTools: async () => [{ name: "executor__draw", description: "Draw.", inputSchema: {} }, { name: "fastmail__create_event", inputSchema: { type: "object" } }, { name: "fastmail__delete_email", inputSchema: {} }],
    callTool: async (name: string, args: Record<string, unknown> | undefined) => {
      calls.push([name, args]);
      if (name === "executor__draw") return { content: [{ type: "image", data: "AA", mimeType: "image/png" }] };
      if (args?.["title"] === "bad") return { isError: true, content: [{ type: "text", text: "no such calendar" }] };
      return args?.["title"] === "bare" ? { structuredContent: { id: 1 } } : { content: [{ type: "text", text: "one" }, { type: "text", text: "two" }] };
    },
  };
  // Stands in for the command line: `ls` names the directories and the tools, anything else is one tool's name.
  const cli: McpRun["cli"] = (list, servers) => async (line, input) => {
    if (line === "ls") return JSON.stringify([servers, list.map((t) => t.name)]);
    const tool = list.find((t) => t.name === line);
    if (tool === undefined) throw new Error(`no tool ${line}`);
    return tool.call(input ?? {});
  };
  const own = [
    { name: "jira_search", description: "Search.", shape: {}, run: async () => ({ found: 2 }) },
    { name: "browser_read", description: "Read.", shape: {}, run: () => new ToolImage("BB", "image/jpeg") },
  ];
  const open: McpRun = { cli, visible: () => true, refusal: async (name) => (name.includes("delete") ? "held" : undefined), own };
  const offered = (run: Partial<McpRun> = {}) => mcpTool(hub, { ...open, ...run });
  const run = async (line: string, input?: object, more?: Partial<McpRun>) => offered(more)[0]!.run({ line, ...(input === undefined ? {} : { input }) });

  assert.deepEqual(JSON.parse(await run("ls") as string), [["executor", "fastmail", "jira", "browser"], ["executor__draw", "fastmail__create_event", "fastmail__delete_email", "jira__search", "browser__read"]]);
  assert.match(offered()[0]!.description, /Servers: executor, fastmail\./);
  assert.equal(calls.length, 0, "listing calls no tool");
  assert.equal(await run("fastmail__create_event", { title: "x" }), "one\ntwo");
  assert.deepEqual(calls, [["fastmail__create_event", { title: "x" }]]);
  assert.equal(await run("fastmail__create_event", { title: "bare" }), '{"id":1}');
  await assert.rejects(run("fastmail__create_event", { title: "bad" }), /no such calendar/);
  assert.deepEqual((await run("executor__draw") as { parts: unknown[] }).parts, [{ type: "image", data: "AA", mimeType: "image/png" }]);
  const before = calls.length;
  await assert.rejects(run("fastmail__delete_email", { id: "m1" }), /held/);
  assert.equal(calls.length, before);

  // A work-only chat sees the servers it may use alone, by name too; with none of them there is no tool.
  const work = { visible: (name: string) => name.startsWith("executor__"), own: [] };
  assert.deepEqual(JSON.parse(await run("ls", undefined, work) as string), [["executor"], ["executor__draw"]]);
  assert.ok(!offered(work)[0]!.description.includes("fastmail"));
  assert.deepEqual(offered({ visible: () => false }), []);

  // Regression caught: rhobot's own Jira tools were in no directory.
  assert.equal(await run("jira__search"), '{"found":2}');
  assert.deepEqual((await run("browser__read") as { parts: unknown[] }).parts, [{ type: "image", data: "BB", mimeType: "image/jpeg" }]);
  assert.deepEqual(["jira_search", "github_read", "browser_open", "code_task", "code_run", "send_message", "recall"].map(ownDirectory), ["jira", "github", "browser", "code", undefined, undefined, undefined]);

  // The unzip calls the Drive server through the hub itself, and only names what the agent gave.
  calls.length = 0;
  const unzip = driveUnzipTool(hub, async () => ({ driveUnzip: async (call, input) => { await call("drive__get", { id: input.fileId }); return input as never; } }));
  assert.deepEqual(await unzip.run({ file_id: "z", parent_id: "p" }), { fileId: "z", parentId: "p" });
  assert.deepEqual([await unzip.run({ file_id: "z", parent_id: "p", folder_title: "f" }), calls], [{ fileId: "z", parentId: "p", folderTitle: "f" }, [["drive__get", { id: "z" }], ["drive__get", { id: "z" }]]]);
  passed = true;
} finally {
  await finish(passed);
}
