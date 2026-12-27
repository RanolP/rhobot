// Checks: how the log names the MCP servers it starts. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { launchOf, McpHub } from "../../src/mcp/hub.ts";
import { finish } from "../check-light.ts";

let passed = false;
try {
  // MCP servers are set by hand outside the source, so the hub's log names the ones a package runner fetches unpinned.
  {
    const of = (command: string, ...args: string[]) => launchOf({ command, args });
    assert.equal(launchOf({ url: "https://x.test/mcp?key=k" }), "http");
    assert.equal(of("/usr/bin/node", "server.js"), "stdio");
    assert.equal(of("/opt/bin/npx", "-y", "@scope/mcp"), "npx UNPINNED @scope/mcp");
    assert.equal(of("npx", "-y", "mcp@latest", "--key", "k"), "npx UNPINNED mcp@latest");
    assert.equal(of("npx", "mcp@4"), "npx UNPINNED mcp@4");
    assert.equal(of("npx", "--package=@scope/mcp@1.2.3", "serve"), "npx");
    assert.equal(of("pnpm", "dlx", "mcp@1.2.3-beta.1"), "pnpm dlx");
    assert.equal(of("uvx", "--python", "3.12", "--from", "mcp==1.4.0", "--with", "litellm", "serve"), "uvx UNPINNED litellm");
    assert.equal(of("uv", "tool", "run", "mcp>=1.4.0"), "uv tool run UNPINNED mcp>=1.4.0");
    const logs: string[] = [];
    const hub = new McpHub({ secret: async () => undefined, log: (m) => logs.push(m) });
    const set = { a: { url: "https://x.test/mcp" }, b: { command: "npx", args: ["mcp"] } };
    await hub.configure(set);
    await hub.configure({ ...set });
    assert.deepEqual(logs, ["mcp servers: a http; b npx UNPINNED mcp"]);
  }
  passed = true;
} finally {
  await finish(passed);
}
