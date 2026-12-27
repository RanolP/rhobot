// Checks: a tool call that takes long tells its client that it is still at work, over a run's own route. Run alone: node scripts/checks/run-routes.ts.
import assert from "node:assert/strict";
import { mock } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { serveRunRoutes } from "../../src/mcp/run-routes.ts";
import { finish, together, until } from "../check-light.ts";

const MINUTE = 60_000;
const routes = await serveRunRoutes("check");
const clients: Client[] = [];

/** Calls a tool that answers when end is called, through a client that gives up after five silent minutes. */
async function call(name: string) {
  let end: (text: string) => void = () => {};
  let started = false;
  const route = routes.open([{ name, description: "", shape: {}, run: () => new Promise((r) => { end = r; started = true; }) }]);
  const client = new Client({ name: "check", version: "1.0.0" });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(route.config.url)) as Parameters<Client["connect"]>[0]);
  const seen = { told: 0, over: "" };
  const got = client.callTool({ name, arguments: {} }, undefined, { timeout: 5 * MINUTE, resetTimeoutOnProgress: true, onprogress: () => { seen.told++; } })
    .then((r) => { seen.over = JSON.stringify(r.content); }, (error: unknown) => { seen.over = String(error); });
  await until(() => started, `${name} to start`);
  return { seen, got, end: (text: string) => end(text) };
}

let passed = false;
try {
  // The clock is the check's from here, for the server and its clients alike; the sockets between them are real.
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const [slow, hung] = await Promise.all([call("slow"), call("hung")]);
  const minutes = async (from: number, to: number) => {
    for (let m = from; m <= to; m++) {
      mock.timers.tick(MINUTE);
      await until(() => hung.seen.told === m || hung.seen.over !== "", `word after ${m} minutes`);
    }
  };
  // Longer than the client waits in silence: only the word that it is still at work keeps the call.
  await minutes(1, 7);
  await until(() => slow.seen.told === 7, "the slow call's word");
  assert.equal(slow.seen.over, "");
  slow.end("done");
  await slow.got;
  assert.match(slow.seen.over, /done/);
  // One that never ends stops saying so, and is given up.
  await minutes(8, 25);
  mock.timers.tick(5 * MINUTE - 1);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(hung.seen, { told: 25, over: "" });
  mock.timers.tick(1);
  await hung.got;
  assert.match(hung.seen.over, /timed out/i);
  passed = true;
} finally {
  mock.timers.reset();
  await together(...clients.map((c) => () => c.close()));
  await routes.close();
  await finish(passed);
}
