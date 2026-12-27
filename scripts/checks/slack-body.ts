// Checks: how a Slack call is encoded. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { slackBody } from "../../src/interfaces/slack.ts";
import { finish } from "../check-light.ts";

let passed = false;
try {
  // bwc3. Regression caught: Slack read methods (conversations.replies for a linked message or thread context) got a JSON
  // body and answered invalid_arguments, which the context reads swallowed; plain arguments go as form fields.
  {
    const read = slackBody({ channel: "C1", ts: "1797394048.410839", limit: 50, cursor: undefined });
    assert.equal(read.headers["Content-Type"], "application/x-www-form-urlencoded");
    assert.equal(read.body, "channel=C1&ts=1797394048.410839&limit=50");
    const post = slackBody({ channel: "C1", blocks: [{ type: "section" }] });
    assert.ok(post.headers["Content-Type"]?.startsWith("application/json") && JSON.parse(post.body).blocks.length === 1);
  }
passed = true;
} finally {
  await finish(passed);
}
