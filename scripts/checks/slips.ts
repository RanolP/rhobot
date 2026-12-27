// Checks: taking back what was done with the slips of a canvas. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { finish } from "../check-light.ts";

let passed = false;
try {
    {
      // Regression caught: only the last slip thrown away comes back, or one is taken back that is on a canvas the user is not looking at.
      const { begun, stepBack } = await import("../../src/panel/slips.ts");
      const at = (id: string, thread: string, x = 0) => ({ id, thread, x, y: 0, text: id, at: "2026-12-20T00:00:00.000Z" });
      const [made, moved, shelved, elsewhere] = [{ is: at("a", "th-a") }, { was: at("a", "th-a"), is: at("a", "th-a", 9) }, { was: at("a", "th-a", 9), is: at("a", "") }, { was: at("a", ""), is: at("a", "th-b") }];
      const thrown = { was: at("b", "th-a") };
      const steps = [made, moved, thrown, shelved];
      const one = stepBack(steps, "th-a");
      const two = stepBack(one?.rest ?? [], "th-a");
      const three = stepBack(two?.rest ?? [], "th-a");
      assert.deepEqual([one?.step, two?.step, three?.step, three?.rest], [shelved, thrown, moved, [made]]);
      // Carried on to another conversation, it is not pulled out of there by an undo here, which goes on to what was done here.
      assert.deepEqual([stepBack([...steps, elsewhere], "th-a")?.step, stepBack([...steps, elsewhere], "th-b")?.step], [thrown, elsewhere]);
      assert.equal(stepBack([made], "th-b"), undefined);
      // Regression caught: a slip carried by the shelf onto a new chat is thrown away, or fetched back, by an undo after that chat has begun.
      assert.deepEqual(begun([made, moved, shelved, thrown, { was: at("a", ""), is: at("a", "new") }]), [thrown]);
    }
  passed = true;
} finally {
  await finish(passed);
}
