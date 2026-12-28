// Checks: what the desktop tools hand to the driver and back. Run alone: node src/tools/desktop/desktop.check.ts.
import assert from "node:assert/strict";
import { finish } from "../../../scripts/check-light.ts";
import { ToolParts } from "../../threads/tool-result.ts";
import { desktopTools } from "./index.ts";

let passed = false;
try {
  const calls: unknown[][] = [];
  const [cua, discord] = desktopTools({
    desktop: async () => ({ cuaTools: async () => "signatures", cuaCall: async (tool, args) => { calls.push([tool, args]); return { isError: tool.startsWith("bad"), parts: tool === "bad_silent" ? [] : [{ type: "text", text: `did ${tool}` }] }; } }),
    discord: async () => ({ discordScan: async (channels, _call, _sleep, mark) => { calls.push([channels, mark]); return { locked: true } as never; } }),
  });
  assert.equal(await cua!.run({ tool: "list" }), "signatures");
  assert.deepEqual(calls, [], "the list touches no app");
  const done = await cua!.run({ tool: "click" });
  assert.ok(done instanceof ToolParts);
  assert.deepEqual([done.parts, calls.shift()], [[{ type: "text", text: "did click" }], ["click", {}]]);
  await assert.rejects(async () => cua!.run({ tool: "bad", args: { x: 1 } }), /^Error: did bad$/);
  await assert.rejects(async () => cua!.run({ tool: "bad_silent" }), /bad_silent failed/);
  calls.length = 0;
  // Channels are marked read in the user's account only when asked.
  await discord!.run({ channels: [{ query: "a" }] });
  await discord!.run({ channels: [{ query: "a" }], mark_read: true });
  assert.deepEqual(calls, [[[{ query: "a" }], undefined], [[{ query: "a" }], true]]);
  passed = true;
} finally {
  await finish(passed);
}
