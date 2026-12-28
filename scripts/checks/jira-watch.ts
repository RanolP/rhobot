// Checks: what changed on the Jira cards a query finds. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  // bp. Regression caught: the baseline poll emits every matching issue, an update emits twice (or again after a restart), or the changes diff is wrong.
  {
    const { JiraWatch, jiraDebounce, windowedJql } = await import("../../src/sources/jira.ts");
    const { parseSources } = await import("../../src/config/settings.ts");
    const stateFile = join(tmp, "jira-state.json");
    const jqls: string[] = [];
    const row = (key: string, status: string, updated: string, assignee: string | null = "Ann", summary = "S") => ({ key, fields: { summary, status: { name: status }, assignee: assignee ? { displayName: assignee } : null, priority: { name: "High" }, labels: [], updated } });
    let rows = [row("P-1", "To Do", "2026-11-01T09:00:00.000+0900"), row("P-2", "To Do", "2026-11-01T08:00:00.000+0900")];
    const emitted: { type: string; payload: Record<string, unknown> }[] = [];
    const jiraLogs: string[] = [];
    const make = () => new JiraWatch({ stateFile, emit: (e) => void emitted.push(e as never), log: (m) => void jiraLogs.push(m), search: async (jql) => (jqls.push(jql), { issues: rows }), now: () => Date.parse("2026-11-01T00:00:00Z") });
    const source = { jql: "project = P ORDER BY created", everyMin: 5 };
    let jw = make();
    await jw.poll(source);
    assert.equal(emitted.length, 0);
    assert.equal(jqls[0], "(project = P) ORDER BY updated DESC");
    rows = [row("P-1", "In Progress", "2026-11-01T10:00:00.000+0900", null, "S2"), row("P-2", "To Do", "2026-11-01T08:00:00.000+0900"), row("P-3", "To Do", "2026-11-01T10:30:00.000+0900")];
    await jw.poll(source);
    assert.deepEqual(emitted.map((e) => e.payload), [
      { key: "P-1", summary: "S2", status: "In Progress", updated: "2026-11-01T10:00:00.000+0900", changes: [{ field: "summary", from: "S", to: "S2" }, { field: "status", from: "To Do", to: "In Progress" }, { field: "assignee", from: "Ann", to: "-" }] },
      { key: "P-3", summary: "S", status: "To Do", assignee: "Ann", updated: "2026-11-01T10:30:00.000+0900" },
    ]);
    assert.equal(emitted[0]?.type, "jira.issue.updated");
    assert.match(jqls[1] as string, /^\(project = P\) AND updated >= "2026-10-31 00:00" ORDER BY updated DESC$/);
    await jw.poll(source);
    jw = make();
    await jw.poll(source);
    assert.equal(emitted.length, 2); // same poll again, and after a restart: nothing new
    rows = [row("P-2", "Done", "2026-11-01T11:00:00.000+0900"), ...rows.slice(0, 1), ...rows.slice(2)];
    await jw.poll(source);
    assert.equal(emitted.length, 3);
    assert.deepEqual(emitted[2]?.payload["changes"], [{ field: "status", from: "To Do", to: "Done" }]);
    await jw.poll({ jql: "project = Q", everyMin: 5 }); // another query is a new baseline: no events for what it returns
    assert.equal(emitted.length, 3);
    assert.equal(windowedJql("a = b", undefined), "(a = b) ORDER BY updated DESC");
    const rule = jiraDebounce();
    assert.deepEqual(rule.evaluate({ type: "jira.issue.updated", payload: { key: "P-1" } } as never), { key: "jira:P-1", quietMs: 60_000, maxWaitMs: 600_000 });
    assert.equal(rule.evaluate({ type: "file.changed", payload: { key: "P-1" } } as never), "pass");
    assert.deepEqual(parseSources("f", { jira: { jql: "a = b", everyMin: 2 } }).jira, { jql: "a = b", everyMin: 2 });
    assert.throws(() => parseSources("f", { jira: { jql: "", everyMin: 2 } }), /sources.jira.jql/);
    assert.throws(() => parseSources("f", { jira: { jql: "x", everyMin: 0 } }), /sources.jira.everyMin/);
    assert.equal(jiraLogs.length, 0);
    jw.stop();
  }
  passed = true;
} finally {
  await finish(passed);
}
