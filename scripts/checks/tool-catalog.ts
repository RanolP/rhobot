// Checks: the whole catalog a run is offered (what its tools do: thread-tools.ts, memory-tools.ts, relay-tools.ts). Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import type { AgentTools } from "../../src/threads/agent-thread.ts";
import { OUTWARD_TOOLS, toolCatalog } from "../../src/threads/tools.ts";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  // w3. Regression caught: a read-only turn (drive.prepare) can still send, write Jira or deploy, or its tool list changes (prompt cache).
  {
    const mem = new (await import("../../src/memory/okf.ts")).OkfMemory(join(tmp, "readonly-mem"));
    let sent = 0;
    const tools = { sendMessage: async () => { sent++; return undefined; } } as unknown as AgentTools;
    const open = toolCatalog({ tools, deps: { memory: mem } });
    const shut = toolCatalog({ tools: { ...tools, readOnly: "asleep" }, deps: { memory: mem } });
    assert.deepEqual(shut.map((t) => t.name), open.map((t) => t.name));
    for (const name of ["send_message", "self_deploy", "jira_move", "tts_batch"]) assert.ok(OUTWARD_TOOLS.has(name), name);
    await assert.rejects(async () => shut.find((t) => t.name === "send_message")!.run({ text: "hi" }), /refused: asleep/);
    assert.equal(sent, 0);
    await shut.find((t) => t.name === "memory_write")!.run({ path: "prepared/x.md", type: "note", body: "ok" });
    assert.ok(String(await shut.find((t) => t.name === "recall")!.run({ source: "memory", path: "prepared/x.md" })).includes("ok"));
  }

  // The drive and relay tools are offered with a drive, a relay and a thread.
  {
    const names = toolCatalog({ tools: {} as AgentTools, deps: { drive: {} as never, relay: { xSearch: {}, remote: {}, widget: () => {} } as never }, threadId: "t9" }).map((t) => t.name);
    for (const n of ["secret_request", "x_search", "remote_task", "show_widget","agenda_add", "agenda_assess", "agenda_list", "agenda_close", "initiative_gate", "initiative_log", "initiative_feedback", "drive_status"]) assert.ok(names.includes(n), n);
  }
  passed = true;
} finally {
  await finish(passed);
}
