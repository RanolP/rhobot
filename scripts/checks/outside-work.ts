// Checks: credentials stay out of what tools send or keep, and work details out of the tools that send them off this machine. Run alone: node scripts/checks/outside-work.ts.
import assert from "node:assert/strict";
import { outgoingRefusal, outsideWorkOffenders } from "../../src/guard/outbound.ts";
import { finish } from "../check-light.ts";

let passed = false;
try {
  // Regression caught: remote_task, merged from two tools, lost the gate for the text that steers a running session.
  assert.equal(outsideWorkOffenders("remote_task", { action: "send", id: "s1", text: "acmecorp login" }, ["acmecorp"]).length, 1);
  const terms = () => ["acmecorp"];
  assert.match(outgoingRefusal("x_search", { query: "ACMEcorp login" }, terms) ?? "", /outside the workplace/);
  assert.equal(outgoingRefusal("send_message", { text: "acmecorp login" }, terms), undefined);
  // Regression caught: the credential gate skipped the mcp tool, so a token could go into a remote file, mail or event; or a
  // token at the start of a line was not seen.
  const token = `ghp_${"a".repeat(36)}`;
  assert.match(outgoingRefusal("mcp", { line: "x", input: { when: { start: `key\n${token}` } } }, terms) ?? "", /credential gate/);
  assert.equal(outgoingRefusal("recall", { query: token }, terms), undefined);
  // A credential inside encoded bytes is refused as it is in plain content.
  const hidden = Buffer.from(`\x00\xff key 123456789:${"AA"}${"b".repeat(33)}\n`, "latin1").toString("base64");
  assert.match(outgoingRefusal("send_file", { content_base64: hidden, file_name: "a.mid" }, terms) ?? "", /credential gate/);
  passed = true;
} finally {
  await finish(passed);
}
