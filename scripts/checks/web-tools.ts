// Checks: web_read as the catalog offers it (the readers: web-read.ts). Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import type { AgentTools } from "../../src/threads/agent-thread.ts";
import { toolCatalog } from "../../src/threads/tools.ts";
import { finish } from "../check-light.ts";

let passed = false;
try {
  // Regression caught: a guest's reads spent the user's Gemini plan or reached the personal servers once web_read held those readers.
  let spent = 0;
  const deps = { geminiFetch: async () => { spent++; return undefined; }, hub: { serverNames: () => ["parallel-search"], listTools: async () => [], callTool: async () => { spent++; return {}; } } } as never;
  const reader = (tools: object) => toolCatalog({ tools: tools as AgentTools, deps }).find((t) => t.name === "web_read")!;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;
  try {
    await assert.rejects(async () => reader({}).run({ url: "https://youtu.be/dQw4w9WgXcQ" }), /logged out/);
    assert.equal(spent, 1);
    await assert.rejects(async () => reader({ guest: true }).run({ url: "https://youtu.be/dQw4w9WgXcQ" }));
  } finally { globalThis.fetch = realFetch; }
  assert.equal(spent, 1, "a guest's video link is read as a page");
  passed = true;
} finally {
  await finish(passed);
}
