// Checks: what a Slack guest may reach. Run alone: node src/tools/guest/guest.check.ts.
import assert from "node:assert/strict";
import { finish } from "../../../scripts/check-light.ts";
import type { NeutralTool } from "../../threads/tool-def.ts";
import { guestTools, permalinkChannel, type GuestRun } from "./index.ts";

let passed = false;
try {
  // The gate names the channel that is read: a second /archives/ in the query passed as this channel while another was read.
  assert.equal(permalinkChannel("https://team.slack.com/archives/C0ABC/p1797394048410839?thread_ts=1797390000.000100"), "C0ABC");
  for (const other of ["https://team.slack.com/archives/C0OTHER?x=/archives/C0ABC/p1797394048410839", "https://team.slack.com/archives/C0OTHER#/archives/C0ABC/p1797394048410839", "https://team.slack.com/archives/C0ABC"]) assert.equal(permalinkChannel(other), undefined);

  // A guest gets only the read tools and the answer: no memory, recall, agenda, schedules, files or writes, whatever the host offers.
  const all = ["send_message", "send_file", "send_chart", "send_blocks", "schedule", "recall", "memory_write", "jira_search", "jira_move", "mail_unsubscribe", "mcp", "agenda_add", "slack_read", "slack_image", "slack_reply", "slack_search"];
  const base = all.map((name): NeutralTool => ({ name, description: `${name}.`, shape: {}, run: (args) => (name === "slack_image" ? args : { read: (args as { url?: string }).url }) }));
  const names = (run: GuestRun) => guestTools(base, run).map((t) => t.name);
  assert.deepEqual(names({}), ["send_message", "send_chart", "send_blocks", "jira_search", "slack_read", "slack_image"]);

  // It reads Slack only in its own channel; without one, nowhere.
  const read = async (run: GuestRun, channel: string) => guestTools(base, run).find((t) => t.name === "slack_read")!.run({ url: `https://x.slack.com/archives/${channel}/p1797394048410839` });
  assert.deepEqual(await read({ channel: "C1" }, "C1"), { read: "https://x.slack.com/archives/C1/p1797394048410839" });
  assert.ok("error" in (await read({ channel: "C1" }, "C2") as object));
  assert.ok("error" in (await read({}, "C1") as object));

  // Images too: the guest cannot name another channel.
  const look = async (run: GuestRun) => guestTools(base, run).find((t) => t.name === "slack_image")!.run({ file: "F1", channel: "C2" });
  assert.deepEqual(await look({ channel: "C1" }), { file: "F1", channel: "C1" });
  assert.ok("error" in (await look({}) as object));

  const opened: unknown[] = [];
  const opener = guestTools(base, { openCodeChannel: async (...args) => { opened.push(args); } }).find((t) => t.name === "open_code_channel")!;
  await opener.run({ name: "n", brief: "b" });
  assert.deepEqual(opened, [["n", "b"]]);

  // A wish to improve rhobot becomes an agenda item the owner decides on. Channel text shapes the request even when the owner
  // asks, so it is never auto-built; and a thread files at most 3.
  const added: { thread: string; implementable: boolean; why: string }[] = [];
  const filed = new Map<string, number>();
  const improve = async (threadId: string, owner: boolean) => guestTools(base, { improve: { threadId, owner, filed, agendaAdd: (thread, spec) => (added.push({ thread, ...spec }), { id: "a1" }) } }).find((t) => t.name === "improve_request")!.run({ what: "w", why: "y" });
  for (const owner of [false, true, false]) assert.deepEqual(await improve("g1", owner), { id: "a1" });
  assert.deepEqual(added.map((a) => [a.thread, a.implementable, /by the owner;/.test(a.why)]), [["g1", false, false], ["g1", false, true], ["g1", false, false]]);
  assert.ok("error" in (await improve("g1", true) as object));
  assert.equal(added.length, 3);
  assert.deepEqual(await improve("g2", false), { id: "a1" });
  passed = true;
} finally {
  await finish(passed);
}
