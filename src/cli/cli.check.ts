// Checks: tools as a command line. Run alone: node src/cli/cli.check.ts.
import assert from "node:assert/strict";
import { finish } from "../../scripts/check-light.ts";
import { createMcpCli, stages, words } from "./index.ts";

let passed = false;
try {
  // ls and search list one line per tool, --help shows the options from the schema, a spaced name finds the underscored
  // tool, option values get their field's type, and | filters cut the text before it reaches the model; a wrong command
  // says what would work.
  const string = { type: "string" };
  const got: unknown[] = [];
  const jira = { name: "jira_search", description: "Search Jira with JQL. Long tail.", schema: { type: "object", properties: { jql: { type: "string", description: "the query" }, max: { type: "number" } }, required: ["jql"] }, call: async (a: unknown) => (got.push(a), "A-1 bug one\nA-2 feature\nA-3 Bug two") };
  const mcp = createMcpCli([jira, { name: "recall", description: "Look things up.", schema: { type: "object", properties: { query: string } }, call: async () => '{"items":[{"id":1},{"id":2}]}' }]);
  assert.deepEqual(words(`a 'b c' "d\\"e" f\\ g`), ["a", "b c", 'd"e', "f g"]);
  assert.deepEqual(stages(`x --q 'a|b' | grep y`), ["x --q 'a|b'", "grep y"]);
  assert.match(await mcp("ls"), /^jira search\s+Search Jira with JQL\.$/m);
  assert.equal((await mcp("search jql")).split("\n").length, 1);
  const manual = await mcp("jira search --help");
  assert.ok(manual.includes("--jql <string> (required)  the query") && manual.includes("--max <number>"), manual);
  assert.equal(await mcp("jira search --jql 'project = A' --max 2 | grep -i bug | head 1"), "A-1 bug one");
  assert.deepEqual(got.at(-1), { jql: "project = A", max: 2 });
  assert.equal(await mcp(`jira_search {"jql":"x"} | wc -l`), "3");
  assert.equal(await mcp("recall | jq .items[].id"), "[\n 1,\n 2\n]");
  await assert.rejects(mcp("jira search --nope 1"), /no option --nope/);
  await assert.rejects(mcp("nothing here"), /mcp\('ls'\)/);

  // Servers are directories. Regression caught: the <server>__<tool> names skills and notes use stopped working.
  const calls: { name: string; args: unknown }[] = [];
  const event = { type: "object", properties: { title: string, count: { type: "integer" }, when: { type: "object", properties: { start: string } } }, required: ["title"] };
  const remote = (name: string, description: string, schema: { [key: string]: unknown } = { type: "object" }) => ({ name, description, schema, call: async (args: unknown) => (calls.push({ name, args }), "one\ntwo") });
  const run = createMcpCli([remote("executor__parallel", "Search the web."), remote("fastmail__create_event", "Create an event. More.", event), remote("fastmail__delete_email", "Delete mail.", { type: "object", properties: { id: string } }), { ...jira, name: "jira__search" }], ["executor", "fastmail", "down", "jira"]);
  assert.match(await run("ls"), /^executor\/ 1 tools: parallel\nfastmail\/ 2 tools: create_event, delete_email\ndown\/ 0 tools: \njira\/ 1 tools: search/);
  assert.match(await run("ls fastmail/"), /^fastmail create_event Create an event\.$/m);
  assert.match(await run("ls down"), /not logged in/);
  await assert.rejects(run("ls nope"), /no server "nope"/);
  // Regression caught: `fastmail --help` was "no tool", and a wrong tool name in a server did not say the right ones.
  for (const line of ["fastmail --help", "fastmail", "fastmail/"]) assert.match(await run(line), /^fastmail create_event Create an event\.$/m, line);
  await assert.rejects(run("fastmail make_event --title x"), /no tool "make_event" in fastmail: create_event, delete_email/);
  await assert.rejects(run("nope --help"), /no tool "nope --help"/);
  assert.match(await run("search web"), /^executor parallel/);
  const eventHelp = await run("fastmail create_event --help");
  assert.ok(eventHelp.includes("--title <string> (required)") && eventHelp.includes('"start"'), eventHelp);
  assert.equal(calls.length, 0, "reading about tools calls none");
  assert.equal(await run("fastmail create_event --title 'a b' --count 2 | tail 1"), "two");
  assert.deepEqual(calls.at(-1), { name: "fastmail__create_event", args: { title: "a b", count: 2 } });
  for (const typed of ["fastmail__create_event", "mcp__rhobot-hub__fastmail__create_event", "fastmail/create_event"]) {
    await run(typed, { title: "x", when: { start: "9" } });
    assert.deepEqual(calls.at(-1), { name: "fastmail__create_event", args: { title: "x", when: { start: "9" } } }, typed);
  }
  await run('fastmail__delete_email {"id":"m1"}');
  assert.deepEqual(calls.at(-1), { name: "fastmail__delete_email", args: { id: "m1" } });

  // Regression caught: `grep jira` was "no tool", and `search jira` answered with nothing.
  assert.match(await run("grep jira"), /^jira search\s+Search Jira/m);
  assert.match(await run("search jql"), /^jira search/m);
  assert.equal(await run("jira_search --jql x | grep -i BUG | wc -l"), "2");
  for (const line of ["grep nothing-like-this", "search nothing-like-this"]) assert.match(await run(line), /^no tool matches/, line);
  assert.equal(await run("search nothing-like-this | wc -l"), "0");
  passed = true;
} finally {
  await finish(passed);
}
