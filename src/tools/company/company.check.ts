// Checks: how the scrum tool drives the board, and which Slack reads are offered. Run alone: node src/tools/company/company.check.ts.
import assert from "node:assert/strict";
import { finish } from "../../../scripts/check-light.ts";
import { ToolParts } from "../../threads/tool-result.ts";
import { scrumTool, slackTools } from "./index.ts";

let passed = false;
try {
  const calls: unknown[][] = [];
  let today = false;
  const scrum = scrumTool({
    store: {
      build: (_day?: unknown, submit?: boolean) => ({ text: submit ? "copy" : "board" }), hasToday: () => today, carryover: () => { today = true; calls.push(["carryover"]); },
      command: (...a: unknown[]) => { calls.push(a); return "ok"; }, addBatch: (items: unknown[]) => { calls.push(["add", items]); return ["x", "y"]; },
    } as never,
    sync: async () => ["[new] a", "[done] b"],
  });
  const run = async (args: object) => scrum.run(args);
  assert.deepEqual(await run({ action: "show" }), { board: "board", submit: "copy" });
  assert.equal(await run({ action: "sync" }), "[new] a\n[done] b");
  assert.equal(await run({ action: "add", items: [{ title: "t" }] }), "x\ny");
  assert.deepEqual(calls.splice(0), [["carryover"], ["add", [{ title: "t" }]]], "the last board is carried over once");
  // Empty text clears: said as --clear where the board needs it.
  for (const args of [{ action: "link", id: "a", text: " K-1 " }, { action: "link", id: "a" }, { action: "move", id: "a" }, { action: "state", ids: ["a"], text: "" }, { action: "subgroup", ids: ["a", "b"], text: "" }, { action: "big3", ids: ["a", "b", "c"] }, { action: "done", id: "a" }]) await run(args);
  assert.deepEqual(calls.splice(0), [["link", ["a", "K-1"]], ["link", ["a", "--clear"]], ["move", ["a", "--clear"]], ["state", ["a"]], ["subgroup", ["a", "b", "--clear"]], ["big3", ["a", "b", "c"]], ["done", ["a"]]]);

  const read = async (...a: unknown[]) => { calls.push(a); return "thread"; };
  assert.deepEqual(slackTools({ read }).map((t) => t.name), ["slack_read"]);
  const slack = slackTools({ read, profile: async (who) => ({ user: { name: who }, photo: { data: "AA", mimeType: "image/png" } }) as never, search: async (...a) => { calls.push(a); return []; } });
  assert.deepEqual(slack.map((t) => t.name), ["slack_read", "slack_profile", "slack_search"]);
  await slack[0]!.run({ url: "u", query: "q" });
  await slack[2]!.run({ query: "q", limit: 3 });
  assert.deepEqual(calls, [["u", "q"], ["q", { limit: 3 }]]);
  const profile = await slack[1]!.run({ who: "U1" });
  assert.ok(profile instanceof ToolParts);
  assert.deepEqual(profile.parts, [{ type: "text", text: '{"name":"U1"}' }, { type: "image", data: "AA", mimeType: "image/png" }]);
  const image = await slackTools({ read, image: async (file, channel) => ({ name: `${file} ${channel}`, data: "AA", mimeType: "image/png" }) })[1]!.run({ file: "F1", channel: "C1" });
  assert.ok(image instanceof ToolParts);
  assert.deepEqual(image.parts, [{ type: "text", text: "F1 C1" }, { type: "image", data: "AA", mimeType: "image/png" }]);
  passed = true;
} finally {
  await finish(passed);
}
