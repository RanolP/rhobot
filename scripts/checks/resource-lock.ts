// Checks: a named thing only one thread holds at a time. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { finish } from "../check-light.ts";

let passed = false;
try {
  {
    // ResourceBroker.lock: a second holder on the same name waits until the first returns it; other names do not wait
    const { ResourceBroker } = await import("../../src/orchestrator/resources.ts");
    const broker = new ResourceBroker({ log: () => undefined });
    const order: string[] = [];
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const first = broker.lock("jira-card:P-1", "t-a", async () => { order.push("a-in"); await gate; order.push("a-out"); });
    const second = broker.lock("jira-card:P-1", "t-b", async () => { order.push("b-in"); });
    await broker.lock("jira-card:P-2", "t-c", async () => { order.push("c"); });
    assert.deepEqual(broker.list().find((r) => r.key.includes("P-1"))?.waiting, ["t-b"]);
    open();
    await Promise.all([first, second]);
    assert.deepEqual(order, ["a-in", "c", "a-out", "b-in"]);
    assert.deepEqual(broker.list(), []);
    // a failing body still returns the lock
    await assert.rejects(broker.lock("x", "t-a", async () => { throw new Error("boom"); }), /boom/);
    assert.deepEqual(broker.list(), []);
  }
  passed = true;
} finally {
  await finish(passed);
}
