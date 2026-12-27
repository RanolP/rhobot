// Checks: web_read and web_search as the catalog offers them (the readers: web-read.ts). Run alone: node scripts/checks/<file>.ts.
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
  // Regression caught: a Nexus run had only the built-in WebSearch, which Fireworks refuses, so it could not search at all.
  const asked: unknown[] = [];
  const hub = { serverNames: () => ["parallel-search"], listTools: async () => [], callTool: async (name: string, args: unknown) => { asked.push([name, args]); return { content: [{ type: "text", text: "found" }] }; } };
  const named = (ownSearch: boolean) => toolCatalog({ tools: {} as AgentTools, deps: { hub } as never, groups: ["web"], ownSearch, ...(ownSearch ? { pageChars: 24_000 } : {}) });
  assert.equal(await named(true).find((t) => t.name === "web_search")?.run({ objective: "o", queries: ["q"] }), "found");
  assert.deepEqual(asked, [["parallel-search__web_search_preview", { objective: "o", search_queries: ["q"] }]]);
  assert.equal(named(true).some((t) => t.name === "mcp"), false, "the rest of the hub stays closed");
  assert.equal(named(false).some((t) => t.name === "web_search"), false);
  // Regression caught: a long page was moved to a file the Nexus run has no tool to open, so the rest of it was lost.
  globalThis.fetch = (async () => new Response(JSON.stringify({ rows: "x".repeat(70_000) }), { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
  try {
    const page = String(await named(true).find((t) => t.name === "web_read")?.run({ url: "https://a.example/tree.json", max_chars: 60_000 }));
    assert.ok(page.length < 25_000 && /offset 24000/.test(page), page.slice(-200));
    assert.ok(String(await named(false).find((t) => t.name === "web_read")?.run({ url: "https://a.example/tree.json" })).length > 50_000);
  } finally { globalThis.fetch = realFetch; }
  const work = toolCatalog({ tools: { work: true } as AgentTools, deps: { hub } as never, groups: ["web"], ownSearch: true });
  assert.equal(work.some((t) => t.name === "web_search"), false, "the work chat's queries stay off the personal search server");
  passed = true;
} finally {
  await finish(passed);
}
