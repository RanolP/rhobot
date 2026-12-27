// Checks: the order and the verdict of the deploy gate. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { finish } from "../check-light.ts";

let passed = false;
try {
    // Deploy gate: tree alone first, then typecheck/check/probe side by side; a failure names the first failing stage in gate order
    {
      const { gate } = await import("../../src/supervisor/releases.ts");
      let live = 0;
      let peak = 0;
      const order: string[] = [];
      const fake = (fail?: string) => async (command: string, args: string[]) => {
        const stage = args.includes("--probe") ? "probe" : args[0] === "scripts/check.ts" ? "check" : command.endsWith("tsc") ? "typecheck" : "tree";
        order.push(stage);
        live++;
        peak = Math.max(peak, live);
        await new Promise((r) => setTimeout(r, 5));
        live--;
        return { code: stage === fail ? 2 : 0, output: "" };
      };
      assert.deepEqual(await gate(fake(), "node", "/x"), { ok: true });
      assert.equal(order[0], "tree");
      assert.equal(peak, 3, "typecheck, check and probe overlap");
      const bad = await gate(fake("probe"), "node", "/x");
      assert.equal(bad.ok === false && bad.stage, "probe");
    }
  passed = true;
} finally {
  await finish(passed);
}
