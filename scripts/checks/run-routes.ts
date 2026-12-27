// Checks: a tool call that takes long tells its client that it is still at work, over a run's own route. Run alone: node scripts/checks/run-routes.ts.
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { serveRunRoutes } from "../../src/mcp/run-routes.ts";
import { finish } from "./fixture.ts";

let passed = false;
const routes = await serveRunRoutes("check", 50);
const client = new Client({ name: "check", version: "1.0.0" });
try {
  const route = routes.open([{ name: "slow", description: "", shape: {}, run: () => new Promise((r) => setTimeout(() => r("done"), 700)) }]);
  await client.connect(new StreamableHTTPClientTransport(new URL(route.config.url)) as Parameters<Client["connect"]>[0]);
  let told = 0;
  // Longer than the client waits in silence: only the word that it is still at work keeps the call.
  const got = await client.callTool({ name: "slow", arguments: {} }, undefined, { timeout: 400, resetTimeoutOnProgress: true, onprogress: () => { told++; } });
  assert.match(JSON.stringify(got.content), /done/);
  assert.ok(told >= 3, `told ${told} times`);
  passed = true;
} finally {
  await client.close();
  await routes.close();
  await finish(passed);
}
