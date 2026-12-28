// Checks: which Slack chats are a guest's or the work chat, and what of the memory the work chat reads. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { isPersonalPath } from "../../src/threads/guest.ts";
import { workRecall } from "../../src/threads/memory-tools.ts";
import { isGuestOrigin, isWorkOrigin } from "../../src/threads/origins.ts";
import { finish } from "../check-light.ts";

let passed = false;
try {
  assert.equal(isGuestOrigin({ interface: "Slack", address: "guest:C1:1.2" }), true);
  assert.equal(isGuestOrigin({ interface: "Slack", address: "dm:D1" }), false);
  // The user's company Slack DM is work-only: personal memory and other chats stay out, unless shared from another chat.
  assert.equal(isWorkOrigin({ interface: "Slack", address: "dm:D1" }), true);
  assert.equal(isWorkOrigin({ interface: "Slack", address: "guest:C1:1.2" }), false);
  assert.equal(isWorkOrigin({ interface: "Telegram", address: "dm:D1" }), false);
  const fakeRecall = { name: "recall", description: "", shape: {}, run: async () => [{ path: "finance/x.md" }, { path: "research/y.md" }, { path: "taste/vn/z.md" }] } as never;
  const wr = workRecall(fakeRecall, "w1");
  assert.deepEqual(await wr.run({ source: "memory", query: "q" }), [{ path: "research/y.md" }]);
  assert.ok(/personal memory/.test(JSON.stringify(await wr.run({ source: "memory", path: "./finance/x.md" }))));
  assert.ok(/only its own conversation/.test(JSON.stringify(await wr.run({ all_threads: true }))));
  assert.ok(/only its own conversation/.test(JSON.stringify(await wr.run({ thread: "other" }))));
  assert.ok(Array.isArray(await wr.run({ thread: "w1" })));
  assert.equal(isPersonalPath("research/a.md"), false);
  passed = true;
} finally {
  await finish(passed);
}
