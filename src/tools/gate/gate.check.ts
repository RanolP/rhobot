// Checks: what stands between the agent and its tools. Run alone: node src/tools/gate/gate.check.ts.
import assert from "node:assert/strict";
import { finish } from "../../../scripts/check-light.ts";
import type { NeutralTool } from "../../threads/tool-def.ts";
import { gated, OUTWARD_TOOLS, type Gates } from "./index.ts";

let passed = false;
try {
  const ran: string[] = [];
  const tool = (name: string, run: (args: unknown) => unknown = () => "ok"): NeutralTool => ({ name, description: name, shape: {}, run: (args) => { ran.push(name); return run(args); } });
  const tools = [tool("recall"), tool("send_message"), tool("jira_move"), tool("code_run", () => ({ error: "boom", kind: "cpu", usage: { cpuMs: 7 } })), tool("memory_write", () => { throw new Error("disk"); })];
  const open: Gates = { preview: (name) => `head of ${name}`, refusal: (_tool, args) => (args === "secret" ? "a credential" : undefined) };
  const call = async (gates: Partial<Gates>, name: string, args: unknown = {}) => gated(tools, { ...open, ...gates }).find((t) => t.name === name)!.run(args);

  // Regression caught: a read-only turn (drive.prepare) can still send, write Jira or deploy, or its tool list changes (prompt cache).
  assert.deepEqual(gated(tools, { ...open, readOnly: "asleep" }).map((t) => [t.name, t.description]), tools.map((t) => [t.name, t.description]));
  for (const name of ["send_message", "self_deploy", "jira_move", "tts_batch"]) assert.ok(OUTWARD_TOOLS.has(name), name);
  await assert.rejects(call({ readOnly: "asleep" }, "send_message"), /send_message refused: asleep/);
  assert.deepEqual(ran, []);
  assert.equal(await call({ readOnly: "asleep" }, "recall"), "ok");
  await assert.rejects(call({ readOnly: "asleep" }, "recall", "secret"), /a credential/);

  // A call held for the user, or refused for what it carries, never runs and leaves no row.
  ran.length = 0;
  const rows: unknown[] = [];
  const record = (row: { ms: number }) => { rows.push({ ...row, ms: 0 }); };
  const asked: unknown[] = [];
  const hold = (why?: string) => ({ tools: new Set(["jira_move"]), refusal: async (name: string, args: unknown) => { asked.push([name, args]); return why; } });
  await assert.rejects(call({ record, hold: hold("not asked for") }, "jira_move", { key: "A-1" }), /not asked for/);
  await assert.rejects(call({ record, hold: hold() }, "jira_move", "secret"), /a credential/);
  assert.deepEqual([ran, rows], [[], []]);
  assert.equal(await call({ hold: hold() }, "jira_move"), "ok");
  assert.equal(await call({ hold: hold("not asked for") }, "recall"), "ok");
  assert.deepEqual(asked, [["jira_move", { key: "A-1" }], ["jira_move", "secret"], ["jira_move", {}]], "only the held tools are judged");

  // The ledger tells a failure from a success, code_run's in its value included, and never fails or changes a call.
  await call({ record, threadId: "t" }, "recall");
  assert.deepEqual(await call({ record }, "code_run"), { error: "boom", kind: "cpu", usage: { cpuMs: 7 } });
  await assert.rejects(call({ record }, "memory_write"), /disk/);
  assert.deepEqual(rows, [
    { threadId: "t", tool: "recall", ms: 0, ok: true, input: "head of recall", chars: 2 },
    { tool: "code_run", ms: 0, ok: false, input: "head of code_run", chars: 49, error: "boom", sandbox: { cpuMs: 7, kind: "cpu" } },
    { tool: "memory_write", ms: 0, ok: false, input: "head of memory_write", error: "disk" },
  ]);
  assert.equal(await call({ record: () => { throw new Error("full"); } }, "recall"), "ok");
  passed = true;
} finally {
  await finish(passed);
}
