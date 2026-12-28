// Checks: the tools over subscriptions, the parked events and the route log. Run alone: node src/tools/events/events.check.ts.
import assert from "node:assert/strict";
import { finish } from "../../../scripts/check-light.ts";
import type { NeutralTool } from "../../threads/tool-def.ts";
import { inboxTools, routingTools, watchTools } from "./index.ts";

let passed = false;
try {
  const calls: unknown[][] = [];
  const note = (...a: unknown[]) => { calls.push(a); };
  const caller = (tools: NeutralTool[]) => async (name: string, args: object = {}) => { const tool = tools.find((t) => t.name === name); assert.ok(tool, name); return tool.run(args); };

  // A feed is polled hourly and a page every three hours unless the agent says otherwise.
  const watch = caller(watchTools({ subscribe: async (entry) => { calls.push([entry]); }, unsubscribe: (url) => url === "u", relabel: (url, label) => { calls.push([url, label]); return url === "u"; }, list: () => "list" }));
  await watch("watch_add", { url: "u" });
  await watch("watch_add", { url: "u", kind: "page", note: "n" });
  await watch("watch_add", { url: "u", every_min: 30 });
  assert.deepEqual(calls.splice(0), [[{ url: "u", kind: "rss", everyMin: 60 }], [{ url: "u", kind: "page", everyMin: 180, note: "n" }], [{ url: "u", kind: "rss", everyMin: 30 }]]);
  assert.match(String(await watch("watch_remove", { url: "x" })), /^No watch_add/);
  assert.equal(await watch("watch_label", { url: "u", title: "t" }), "Labelled.");
  assert.deepEqual(calls.splice(0), [["u", { title: "t" }]]);

  // A parked event goes to exactly one place, and a long one is cut in the list.
  const inbox = caller(inboxTools({
    list: () => [{ receivedAt: "now", event: { id: "e1", type: "x", source: "s", payload: { text: "a".repeat(900) } } }],
    drop: (id: string) => { calls.push(["drop", id]); },
    send: async (id: string, to: object) => { calls.push(["send", id, to]); return "t9"; },
  } as never));
  assert.ok(JSON.stringify(await inbox("inbox_list")).length < 800);
  await assert.rejects(inbox("inbox_resolve", { id: "e1", action: "send", why: "w" }), /exactly one/);
  await assert.rejects(inbox("inbox_resolve", { id: "e1", action: "send", thread: "t1", new_thread: true, why: "w" }), /exactly one/);
  assert.deepEqual(calls, []);
  await inbox("inbox_resolve", { id: "e1", action: "drop", why: "w" });
  await inbox("inbox_resolve", { id: "e1", action: "send", thread: "t1", why: "w" });
  assert.deepEqual(await inbox("inbox_resolve", { id: "e1", action: "send", new_thread: true, why: "w" }), { id: "e1", sentTo: "t9", why: "w" });
  assert.deepEqual(calls.splice(0), [["drop", "e1"], ["send", "e1", { threadId: "t1" }], ["send", "e1", { newThread: true }]]);

  // The route log is newest first and narrowed by every word; labels need a thread to come from.
  const records = [{ id: "a", kind: "choose", at: "2026-01-01T00:00:00Z", why: "Mail about x" }, { id: "b", kind: "dispatch", at: "2026-01-02T00:00:00Z", why: "mail" }, { id: "c", kind: "choose", at: "2026-01-03T00:00:00Z", why: "x mail" }];
  const host = { records: () => records, replay: note, label: note, evaluate: note, promptFile: "p.md" } as never;
  const tools = routingTools(host, "t", (r) => ({ id: r.id }));
  assert.ok(!routingTools(host, undefined, () => ({})).some((t) => t.name === "route_label"));
  const route = caller(tools);
  const ids = async (args: object) => ((await route("route_log", args)) as { id: string }[]).map((r) => r.id).join("");
  assert.deepEqual([await ids({}), await ids({ query: "MAIL x" }), await ids({ kind: "dispatch" }), await ids({ since: "2026-01-02T00:00:00Z" }), await ids({ limit: 1 })], ["cba", "ca", "b", "cb", "c"]);
  assert.equal(await route("route_log", { id: "a" }), records[0], "one record is given whole");
  await assert.rejects(route("route_log", { id: "z" }), /no route record z/);
  await route("route_replay", { id: "a" });
  await route("route_eval", {});
  await route("route_label", { ref: "e", expected: "x", why: "w" });
  assert.deepEqual(calls, [["a", { times: 3 }], [{ labels: 10, regressions: 10 }], ["t", { ref: "e", expected: "x", why: "w" }]]);
  passed = true;
} finally {
  await finish(passed);
}
