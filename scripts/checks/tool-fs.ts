// Checks: the toolbox as a tree of files. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { finish } from "../check-light.ts";

let passed = false;
try {
        // The toolbox: one tool is one file whichever way it is called, and every line of the mcp tool is a search, a manual or a run.
        {
          const { placeOf, readLine, readToolSearch, toolDirs, toolRows, toolUse } = await import("../../src/panel/tool-fs.ts");
          const { CORE_TOOLS } = await import("../../src/threads/core-tools.ts");
          for (const name of ["mcp__rhobot-hub__las__check_in", "mcp__las__check_in", "las__check_in"]) assert.equal(placeOf(name), "las/check_in");
          assert.deepEqual(["mcp__rhobot-jira__jira_search", "agenda_add", "report_schedule", "schedule", "self_deploy", "progress", "code_run", "code_task", "slack_read"].map(placeOf), ["jira/search", "agenda/add", "schedule/schedule", "schedule/schedule", "deploy/self_deploy", "chat/progress", "self/code_run", "code/task", "slack/read"]);
          // Nothing of rhobot's own is left lying outside a folder, but the command line itself.
          assert.deepEqual([...CORE_TOOLS].filter((t) => !placeOf(t).includes("/")), ["mcp"]);
          const files = [["las/check_in", "Clock in. For work."], ["las/list_members", "Members."], ["jira/search", "Find cards."]].map(([path, text]) => ({ path: path as string, about: (text as string).split(".")[0] as string, text: text as string, cli: true as const }));
          const all = [...files, { path: "agenda/add", about: "Members too", text: "Members too" }];
          const line = (l: string) => readLine(l, () => all);
          for (const l of ["jira search --jql 'a | b' | head 3", "jira_search --jql x", "jira/search", "jira__search --max 3", 'jira search {"jql": "x"}']) assert.deepEqual(line(l), { op: "run", at: ["jira/search"] }, l);
          assert.deepEqual(line("las check in"), { op: "run", at: ["las/check_in"] });
          assert.deepEqual(line("las list_members --help"), { op: "open", at: ["las/list_members"] });
          assert.deepEqual([line("ls"), line("ls las/")], [{ op: "find", at: [] }, { op: "find", at: ["las"] }]);
          assert.deepEqual(line("ls las | grep -i MEMBERS"), { op: "find", at: ["las"], find: "MEMBERS", hits: ["las/list_members"] });
          assert.deepEqual([line("search work clock").hits, line("grep -i members").hits, line("grep (").hits], [["las/check_in"], ["las/list_members"], []]);
          assert.deepEqual(line("jira search --jql 'unclosed"), { op: "run", at: ["jira/search"] });
          assert.deepEqual(readToolSearch("select:mcp__rhobot-jira__jira_search,WebSearch", undefined), { op: "open", at: ["jira/search", "web/WebSearch"] });
          assert.deepEqual(readToolSearch("jira", '{"name": "mcp__rhobot-jira__jira_show"}'), { op: "find", at: [], find: "jira", hits: ["jira/show"] });
          // What a call carries stays out of its command line; what it is about is said.
          assert.equal(toolUse("mcp__rhobot-chat__send_file", { path: "/a b", caption: "private words", as_photo: true }, undefined, () => []).cmd, "chat send_file --path '/a b' --caption … --as_photo true");
          const dirs = toolDirs(all, ["las", "drive"]);
          const rows = toolRows(dirs, [line("jira search"), line("jira search"), line("ls las | grep -i members")], undefined);
          assert.deepEqual(rows.map((r) => (r.kind === "tool" ? [r.id, r.n, r.hit] : r.kind === "dir" ? [r.id, r.live, r.all] : [r.id, r.more])), [["jira", true, 1], ["jira/search", 2, false], ["las", true, 2], ["las/list_members", 0, true], ["las/…", 1], ["agenda", false, 1], ["drive", false, 0]]);
          // Once a tool runs the search is over; a folder the user opens lists all of it.
          assert.deepEqual(toolRows(dirs, [line("search members"), line("jira search")], "las").map((r) => r.id), ["jira", "jira/search", "agenda", "drive", "las", "las/check_in", "las/list_members"]);
        }
  passed = true;
} finally {
  await finish(passed);
}
