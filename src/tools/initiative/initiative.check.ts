// Checks: what the agenda and initiative tools pass to the drive, and how the agenda is listed. Run alone: node src/tools/initiative/initiative.check.ts.
import assert from "node:assert/strict";
import { finish } from "../../../scripts/check-light.ts";
import { initiativeTools } from "./index.ts";

let passed = false;
try {
  const calls: unknown[][] = [];
  const call = (name: string, result: unknown = name) => (...a: unknown[]) => { calls.push([name, ...a]); return result; };
  const items = [
    { id: "a", threadId: "t", what: "ship the Parser", why: "asked", deferrals: 0 },
    { id: "b", threadId: "u", what: "w".repeat(300), why: "parser notes", condition: "c", due: Date.parse("2026-01-01T00:00:00Z"), deferrals: 2, lastVerdict: { verdict: "wait" } },
  ];
  const tools = initiativeTools({
    agendaAdd: call("add"), agendaAssess: () => undefined, agendaClose: call("close", true), agendaOpen: (thread?: string) => items.filter((i) => thread === undefined || i.threadId === thread),
    gate: call("gate"), log: call("log"), feedback: call("feedback"), status: call("status"), setDial: call("dial"),
  } as never, "t", { DRIVES: ["closure"], MODES: ["ask"], OUTCOMES: ["accepted"], VERDICTS: ["wait"] } as never);
  const run = async (name: string, args: object = {}) => { const tool = tools.find((t) => t.name === name); assert.ok(tool, name); return tool.run(args); };

  await run("agenda_add", { drive: "closure", what: "w", why: "y", notify_if: "more than 3" });
  await run("initiative_gate", { category: "c", p_need: 0.5, value: 1, reversible: true, situation: "s" });
  await run("initiative_log", { category: "c", mode: "ask", what: "w", why: "y" });
  await run("initiative_feedback", { id: "i", outcome: "accepted" });
  await run("drive_dial", { level: -1 });
  assert.deepEqual(calls.splice(0), [
    ["add", "t", { drive: "closure", what: "w", why: "y", notifyIf: "more than 3" }],
    ["gate", { category: "c", pNeed: 0.5, value: 1, reversible: true, situation: "s" }],
    ["log", "t", { category: "c", mode: "ask", what: "w", why: "y" }],
    ["feedback", { threadId: "t", outcome: "accepted", id: "i" }],
    ["dial", -1, undefined],
  ]);
  await assert.rejects(async () => run("agenda_assess", { id: "a", verdict: "later" }), "only the verdicts the drive knows");
  assert.deepEqual(await run("agenda_assess", { id: "z", verdict: "wait" }), { error: "no such open agenda item" });
  assert.deepEqual(await run("agenda_close", { id: "a", status: "done" }), { closed: true });

  // This thread's items come whole, every thread's as short rows; an id is found whichever thread holds it.
  assert.deepEqual(await run("agenda_list"), [items[0]]);
  assert.deepEqual(await run("agenda_list", { all_threads: true, query: "PARSER notes" }), [{ id: "b", thread: "u", what: `${"w".repeat(160)}…`, condition: "c", due: "2026-01-01T00:00:00.000Z", verdict: "wait", deferrals: 2 }]);
  assert.equal(await run("agenda_list", { id: "b" }), items[1]);
  assert.deepEqual(await run("agenda_list", { id: "z" }), { error: "no such open agenda item" });
  passed = true;
} finally {
  await finish(passed);
}
