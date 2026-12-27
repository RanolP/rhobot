// Checks: the router's choices and their labels. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { droppable } from "../../src/orchestrator/destinations.ts";
import { parseClaudeChoice } from "../../src/router/claude.ts";
import { evaluate as evaluateRouting, labelOf, type ChooseRecord, type RouteRecord } from "../../src/router/recording.ts";
import { finish } from "../check-light.ts";

let passed = false;
try {
  // ab4. Invariant: a mail.received carries work (record, unsubscribe, archive) even when nothing is worth telling, so the router
  // is never offered Null for it, alone or inside a batch (a prompt line asking the router not to pick Null was the rejected way).
  assert.equal(droppable({ type: "mail.received", payload: {} }), false);
  assert.equal(droppable({ type: "batch", payload: { events: [{ type: "rss.item" }, { type: "mail.received" }] } }), false);
  assert.equal(droppable({ type: "batch", payload: { events: [{ type: "rss.item" }] } }), true);
  assert.equal(droppable({ type: "rss.item", payload: {} }), true);

  // ac. Regression caught: a label the router invented is accepted and the event is sent to a destination that does not exist.
  assert.equal(parseClaudeChoice({ choice: "Console" }, ["Console", "Null"]), "Console");
  assert.equal(parseClaudeChoice(" Null \n", ["Console", "Null"]), "Null");
  assert.throws(() => parseClaudeChoice({ choice: "Nowhere" }, ["Console", "Null"]), /Nowhere/);

  // Regression caught: a message a code rule put in the main conversation cannot be labeled as misrouted (no router choice), or its label breaks route_eval.
  {
    const at = "2026-01-01T00:00:00.000Z";
    const state = { id: "e2", type: "t", source: "s", payload: {} } as unknown as ChooseRecord["state"];
    const records: RouteRecord[] = [
      { kind: "dispatch", id: "d1", at, eventId: "e1", type: "telegram.message", source: "TelegramDM", via: "rule", destination: "thread:main" },
      { kind: "dispatch", id: "d2", at, eventId: "e1", type: "telegram.message", source: "TelegramDM", via: "front", destination: "thread:main" },
      { kind: "choose", id: "c2", at, stateId: "e2", stateType: "t", state, criteria: { "thread:a": "", Null: "" }, choice: "Null", ms: 1 },
      { kind: "dispatch", id: "d3", at, eventId: "e2", type: "t", source: "s", via: "router", destination: "sink:Null" },
    ];
    const ruled = labelOf(records, { ref: "e1", expected: "thread:other", why: "w" });
    assert.deepEqual(ruled, { kind: "label", stateId: "e1", recorded: "thread:main", expected: "thread:other", why: "w" });
    assert.throws(() => labelOf(records, { ref: "e1", expected: "the other one", why: "w" }), /thread:<id>/);
    assert.throws(() => labelOf(records, { ref: "e9", expected: "Null", why: "w" }), /no placement recorded/);
    const chosen = labelOf(records, { ref: "e2", expected: "thread:a", why: "w" });
    assert.equal(chosen.chooseId, "c2", "a routed event keeps its link to the router's choice");
    assert.throws(() => labelOf(records, { ref: "e2", expected: "thread:other", why: "w" }), /options the router saw/);
    const labeled: RouteRecord[] = [...records, { ...ruled, id: "l1", at, by: "main" }, { ...chosen, id: "l2", at, by: "x" }];
    const result = await evaluateRouting(labeled, { choose: async () => ({ choice: "thread:a" }) }, "live", { labels: 1, regressions: 5 });
    assert.deepEqual([result.fixed, result.kept], ["1/1", "0/0"], "a label without a router choice is not a case");
  }
passed = true;
} finally {
  await finish(passed);
}
