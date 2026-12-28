// Checks: a Jira card's workflow, and moving it hop by hop. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  // bq. Regression caught: move applies a hop the card itself refuses, loses count of the hops already applied, or skips the final status check; flow lists the self-loop or hides an unroutable status.
  {
    const { JiraFlow, arrow } = await import("../../src/jira/flow.ts");
    const { JiraReads } = await import("../../src/jira/cards.ts");
    const cacheFile = join(tmp, "flow", "workflow.json");
    let status = "To Do";
    let blockDevDone = false;
    let postFunction = false;
    const applied: string[] = [];
    const graph: Record<string, { id: string; to: string }[]> = { "To Do": [{ id: "151", to: "To Do" }, { id: "31", to: "In Progress" }], "In Progress": [{ id: "111", to: "Dev Done" }, { id: "5", to: "In QA" }], "Dev Done": [], "In QA": [] };
    const statusOf = (key: string) => (key === "P-1" ? status : key.slice(2));
    const comments: unknown[] = [];
    const mcp = {
      call: async (name: string, args: Record<string, any>) => {
        if (name === "getJiraIssue") return { fields: { project: { key: "P" }, issuetype: { name: "Task" }, status: { name: statusOf(args.issueIdOrKey) } } };
        if (name === "searchJiraIssuesUsingJql") {
          const wanted = /status = "([^"]+)"/.exec(args.jql)?.[1] as string;
          return { issues: wanted === "In QA" ? [] : [{ key: `S-${wanted}` }] }; // no card sits in In QA: unexplored
        }
        if (name === "executeRead" && args.name === "listJiraIssueTransitions") {
          const rows = (graph[statusOf(args.inputs.issueIdOrKey)] ?? []).filter((t) => !(blockDevDone && t.to === "Dev Done"));
          return { transitions: rows.map((t) => ({ id: t.id, name: `to ${t.to}`, to: { name: t.to }, isAvailable: true })) };
        }
        if (name === "transitionJiraIssue") {
          const t = (graph[status] ?? []).find((x) => x.id === args.transitionId);
          if (!t) throw new Error("bad transition");
          applied.push(t.id);
          status = postFunction && t.to === "Dev Done" ? "Done" : t.to;
          return "";
        }
        throw new Error(`unexpected ${name}`);
      },
      addComment: async (key: string, text: string) => (comments.push([key, text]), { id: "77", created: "c", author: { displayName: "Bot" } }),
    };
    const flow = new JiraFlow({ mcp: mcp as never, cacheFile });
    assert.equal(arrow(["31"]), "--31-->");
    assert.equal(arrow(["31", "111"]), "==31==111==>");
    assert.equal(
      await flow.flow("P-1"),
      ["P-1  P:Task", "", "Current: To Do", "You can:", "    --31--> In Progress", "    ==31==111==> Dev Done", "    ==31==5==> In QA", "and you may have future transitions."].join("\n"),
    );
    assert.ok(existsSync(cacheFile));
    blockDevDone = true; // the sampled graph says Dev Done is next, the card itself says no
    await assert.rejects(flow.move("P-1", "dev done"), /only 1 of 2 hops were applied/);
    assert.deepEqual(applied, ["31"]);
    assert.equal(status, "In Progress");
    blockDevDone = false;
    assert.match(await flow.move("P-1", "Dev Done"), /done 1\/1 Dev Done  \[111 to Dev Done\]\n\nP-1 is now in Dev Done$/);
    assert.deepEqual(applied, ["31", "111"]);
    assert.match(await flow.move("P-1", "Dev Done"), /already in Dev Done/);
    status = "To Do";
    postFunction = true;
    await assert.rejects(flow.move("P-1", "Dev Done"), /expected Dev Done but the card is in Done/);
    await assert.rejects(flow.move("P-1", "Nowhere"), /no status "Nowhere"/);
    await assert.rejects(flow.move("P-1", "In "), /matches several statuses/);
    const reads = new JiraReads(mcp as never);
    assert.equal(await reads.commentAdd("P-1", "done it"), "posted: Bot  c  id=77");
    assert.deepEqual(comments, [["P-1", "done it"]]);
    await assert.rejects(reads.commentAdd("P-1", "  "), /empty/);
  }
  passed = true;
} finally {
  await finish(passed);
}
