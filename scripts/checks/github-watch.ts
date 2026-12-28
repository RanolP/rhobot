// Checks: GitHub notifications. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseSources } from "../../src/config/settings.ts";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  // bt. Regression caught: the first gh poll emits every old notification, an update emits twice (or again after a restart), the reasons/repos filters leak, a gh failure (missing, logged out, non-zero exit) crashes or advances the state, or the failure text hides the gh arguments and exit code.
  {
    const { GithubWatch, githubDebounce, htmlUrl } = await import("../../src/sources/github.ts");
    const dir = join(tmp, "github");
    const stateFile = join(dir, "github-state.json");
    const note = (id: string, updated: string, reason: string, repo: string, api: string | null = `https://api.github.com/repos/${repo}/pulls/${id}`) => ({ id, reason, updated_at: updated, subject: { title: `t${id}`, type: "PullRequest", url: api }, repository: { full_name: repo, html_url: `https://github.com/${repo}` } });
    let rows: unknown[] = [note("1", "2026-12-01T00:00:00Z", "mention", "o/r")];
    let fail: { code: number | null; stderr: string; missing?: boolean } | undefined;
    const calls: string[][] = [];
    const gh = async (args: string[]) => {
      calls.push(args);
      return fail ? { code: fail.code, stdout: "", stderr: fail.stderr, ...(fail.missing ? { missing: true } : {}) } : { code: 0, stdout: JSON.stringify(rows), stderr: "" };
    };
    const emitted: { type: string; payload: Record<string, unknown> }[] = [];
    const logsG: string[] = [];
    const mkG = () => new GithubWatch({ stateFile, emit: (i) => emitted.push(i as never), log: (m) => logsG.push(m), gh, now: () => new Date("2026-12-01T00:00:00Z") });
    const src = { everyMin: 2 };
    const g1 = mkG();
    await g1.poll(src);
    assert.equal(emitted.length, 0); // baseline
    assert.ok(!calls[0]?.some((a) => a.startsWith("since=")));
    rows = [note("2", "2026-12-01T00:05:00Z", "review_requested", "o/r"), note("1", "2026-12-01T00:00:00Z", "mention", "o/r")];
    await g1.poll(src);
    assert.deepEqual(emitted.map((e) => e.payload), [{ id: "2", reason: "review_requested", repo: "o/r", type: "PullRequest", title: "t2", url: "https://github.com/o/r/pull/2", updatedAt: "2026-12-01T00:05:00Z" }]);
    assert.ok(calls.at(-1)?.includes("since=2026-12-01T00:00:00Z"));
    await g1.poll(src);
    await mkG().poll(src); // restart
    assert.equal(emitted.length, 1);
    // same thread updated again: a new event; filters apply to emission only
    rows = [note("3", "2026-12-01T00:10:00Z", "subscribed", "o/x"), note("4", "2026-12-01T00:11:00Z", "ci_activity", "o/r", null), note("2", "2026-12-01T00:12:00Z", "comment", "o/r")];
    await mkG().poll({ everyMin: 2, reasons: ["ci_activity", "comment"], repos: ["o/r"] });
    assert.deepEqual(emitted.slice(1).map((e) => [e.payload["id"], e.payload["url"]]), [["4", "https://github.com/o/r"], ["2", "https://github.com/o/r/pull/2"]]);
    assert.equal(htmlUrl("https://api.github.com/repos/o/r/issues/7", undefined), "https://github.com/o/r/issues/7");
    // failures keep the state and are named
    const before = await readFile(stateFile, "utf8");
    const g2 = mkG();
    g2.configure(undefined);
    fail = { code: 1, stderr: "x".repeat(300) };
    rows = [note("9", "2026-12-02T00:00:00Z", "mention", "o/r")];
    await g2.poll(src);
    assert.equal(await readFile(stateFile, "utf8"), before);
    assert.ok(logsG.some((m) => m.includes("api --method GET notifications") && m.includes("exited 1") && m.includes("x".repeat(200)) && !m.includes("x".repeat(201))));
    fail = { code: null, stderr: "spawn gh ENOENT", missing: true };
    await g2.poll(src);
    fail = { code: 4, stderr: "To get started with GitHub CLI, please run:  gh auth login" };
    await g2.poll(src);
    fail = undefined;
    await g2.poll(src);
    assert.deepEqual(emitted.slice(3).map((e) => e.payload["id"]), ["9"]); // recovered: the update missed while failing arrives
    assert.deepEqual(githubDebounce().evaluate({ type: "github.notification", payload: { url: "https://github.com/o/r/pull/2" } } as never), { key: "github:https://github.com/o/r/pull/2", quietMs: 60_000, maxWaitMs: 600_000 });
    const g3 = new GithubWatch({ stateFile: join(dir, "s3.json"), emit: () => {}, log: () => {}, gh: async () => ({ code: 4, stdout: "", stderr: "run gh auth login" }) });
    g3.configure({ everyMin: 60 });
    await g3.poll({ everyMin: 60 });
    assert.equal(g3.status()[0]?.lastError, "run gh auth login");
    g3.stop();
    assert.deepEqual(parseSources("f", { github: {} }).github, { everyMin: 2 });
    assert.deepEqual(parseSources("f", { github: { everyMin: 5, reasons: ["mention"], repos: ["o/r"] } }).github, { everyMin: 5, reasons: ["mention"], repos: ["o/r"] });
    assert.throws(() => parseSources("f", { github: { reasons: "mention" } }), /sources.github.reasons/);
  }
  passed = true;
} finally {
  await finish(passed);
}
