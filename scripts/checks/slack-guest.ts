// Checks: which Slack chats are a guest's or the work chat, and which notes are personal to the work chat (its recall: src/tools/memory). Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { isPersonalPath } from "../../src/threads/guest.ts";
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
  for (const [path, personal] of [["research/a.md", false], ["finance/x.md", true], ["./finance/x.md", true], ["taste/vn/z.md", true]] as const) assert.equal(isPersonalPath(path), personal, path);
  passed = true;
} finally {
  await finish(passed);
}
