// Checks: the mcp command line and the mcp tool. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { finish } from "../check-light.ts";

let passed = false;
try {
  // bwc4. mcpcli (code_run's command line over its read tools): ls and search list one line per tool, --help shows the
  // options from the schema, a spaced name finds the underscored tool, option values get their field's type, and | filters
  // cut the text before it reaches the model; a wrong command says what would work.
  {
    const { createMcpCli, words, stages } = await import("../../src/sandbox/mcpcli.ts");
    const { z } = await import("zod");
    const got: unknown[] = [];
    const mcp = createMcpCli([
      { name: "jira_search", description: "Search Jira with JQL. Long tail.", schema: z.toJSONSchema(z.object({ jql: z.string().describe("the query"), max: z.number().optional() })), call: async (a) => (got.push(a), "A-1 bug one\nA-2 feature\nA-3 Bug two") },
      { name: "recall", description: "Look things up.", schema: z.toJSONSchema(z.object({ query: z.string().optional() })), call: async () => '{"items":[{"id":1},{"id":2}]}' },
    ]);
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

    // The mcp tool, every connected server behind one definition. Regression caught: each remote tool put its own name in
    // every session's tool list; a work-only chat read the personal servers' names or called them; a destructive call
    // typed as a command line went around the intent guard; the <server>__<tool> names skills and notes use stopped working.
    {
      const { toolCatalog } = await import("../../src/threads/tools.ts");
      const calls: { name: string; args: unknown }[] = [];
      const event = { type: "object" as const, properties: { title: { type: "string" }, count: { type: "integer" }, when: { type: "object", properties: { start: { type: "string" } } } }, required: ["title"] };
      const tool = (name: string, description: string, inputSchema: { type: "object" } = { type: "object" }) => ({ name, description, inputSchema });
      const remote = {
        serverNames: () => ["executor", "fastmail", "down"],
        listTools: async () => [tool("executor__parallel", "Search the web."), tool("fastmail__create_event", "Create an event. More.", event), tool("fastmail__delete_email", "Delete mail.", { type: "object", properties: { id: { type: "string" } } } as { type: "object" })],
        callTool: async (name: string, args: Record<string, unknown> | undefined) => {
          calls.push({ name, args });
          if (name === "executor__parallel") return { content: [{ type: "image", data: "AA", mimeType: "image/png" }] };
          return args?.["title"] === "bad" ? { isError: true, content: [{ type: "text", text: "no such calendar" }] } : { content: [{ type: "text", text: "one\ntwo" }] };
        },
      };
      let verdict = "injected";
      const deps = { hub: remote, intent: async () => ({ ok: verdict === "asked", verdict }) };
      const offered = (tools: object, extra: object = {}) => toolCatalog({ tools: tools as never, deps, threadId: "t", ...extra }).find((t) => t.name === "mcp");
      const run = async (line: string, input?: object, tools: object = {}) => offered(tools)!.run({ line, ...(input === undefined ? {} : { input }) }) as Promise<string>;
      assert.match(await run("ls"), /^executor\/ 1 tools: parallel\nfastmail\/ 2 tools: create_event, delete_email\ndown\/ 0 tools/);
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
      assert.equal(calls.length, 0); // reading about tools calls none
      assert.equal(await run("fastmail create_event --title 'a b' --count 2 | tail 1"), "two");
      assert.deepEqual(calls.at(-1), { name: "fastmail__create_event", args: { title: "a b", count: 2 } });
      for (const typed of ["fastmail__create_event", "mcp__rhobot-hub__fastmail__create_event", "fastmail/create_event"]) {
        await run(typed, { title: "x", when: { start: "9" } });
        assert.deepEqual(calls.at(-1), { name: "fastmail__create_event", args: { title: "x", when: { start: "9" } } }, typed);
      }
      await assert.rejects(run("fastmail create_event --title bad"), /no such calendar/);
      assert.deepEqual((await run("executor parallel") as unknown as { parts: unknown[] }).parts, [{ type: "image", data: "AA", mimeType: "image/png" }]);
      const before = calls.length;
      // Regression caught: the credential gate skipped the mcp tool, so a token could go into a remote file, mail or event.
      const token = `ghp_${"a".repeat(36)}`;
      await assert.rejects(run("fastmail create_event", { title: "x", when: { start: `key\n${token}` } }), /credential gate/);
      await assert.rejects(run(`fastmail create_event --title ${token}`), /credential gate/);
      for (const line of ["fastmail delete_email --id m1", 'fastmail__delete_email {"id":"m1"}']) await assert.rejects(run(line), /intent guard \(injected\)/);
      assert.equal(calls.length, before);
      const unguarded = toolCatalog({ tools: {} as never, deps: { hub: remote }, threadId: "t" }).find((t) => t.name === "mcp")!;
      await assert.rejects(Promise.resolve(unguarded.run({ line: "fastmail delete_email --id m1" })), /held/);
      verdict = "asked";
      assert.equal(await run("fastmail delete_email --id m1 | wc -l"), "2");
      const work = { work: true };
      assert.ok(!offered(work)!.description.includes("fastmail"));
      assert.ok(!(await run("ls", undefined, work)).includes("fastmail"));
      await assert.rejects(run("fastmail create_event --title x", undefined, work), /no tool/);
      assert.equal(offered({ guest: true }), undefined);
      assert.equal(offered({}, { groups: ["jira"] }), undefined);

      // Regression caught: `grep jira` was "no tool", `search jira` answered with nothing, and rhobot's own Jira tools were
      // in no directory; a guarded or refused tool must stay so when typed here.
      const jql: string[] = [], posted: string[] = [];
      const jira = { reads: { search: async (q: string) => (jql.push(q), "A-1 bug\nA-2 task"), commentAdd: async (k: string) => (posted.push(k), "ok") }, flow: {}, edit: {} };
      verdict = "injected";
      const withJira = (tools: object = {}) => {
        const t = toolCatalog({ tools: tools as never, deps: { ...deps, jira } as never, threadId: "t" }).find((x) => x.name === "mcp")!;
        return (line: string) => Promise.resolve(t.run({ line })) as Promise<string>;
      };
      const own = withJira();
      assert.match(await own("ls"), /^jira\/ \d+ tools: search, show/m);
      assert.match(await own("grep jira"), /^jira search\s+Run a JQL query/m);
      assert.match(await own("search jql"), /^jira search/m);
      assert.match(await own("jira search --help"), /--jql <string> \(required\)/);
      assert.equal(await own("jira search --jql 'project = A' | grep -i BUG"), "A-1 bug");
      assert.equal(await own("jira_search --jql x | wc -l"), "2");
      assert.deepEqual(jql, ["project = A", "x"]);
      await assert.rejects(own("jira comment_add --key A-1 --text hi"), /intent guard/);
      await assert.rejects(withJira({ readOnly: "a fork" })("jira comment_add --key A-1 --text hi"), /refused/);
      assert.deepEqual(posted, []);
      assert.match(await own("grep nothing-like-this"), /^no tool matches/);
      assert.match(await own("search nothing-like-this"), /^no tool matches/);
      assert.equal(await own("search nothing-like-this | wc -l"), "0");
    }
  }
passed = true;
} finally {
  await finish(passed);
}
