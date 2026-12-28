// Checks: issues drafted in a note and filed on GitHub. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { finish } from "../check-light.ts";

let passed = false;
try {
  // gi. Issues drafted in a note: only the user's yes files them, #KEY becomes the number (also of an issue filed later),
  // a # line in a code block is no heading, and a failure half way names what is and is not on GitHub.
  {
    const { GithubIssues } = await import("../../src/github/issues.ts");
    const { githubIssuesTool } = await import("../../src/threads/note-tools.ts");
    const note = "---\ntype: note\n---\nintro\n\n# A. first\n\nsee #B and #59\n```sh\n# B. not a heading\n#[test]\n```\n\n# B. second\n\nplain\n";
    const run = async (choice: boolean, failAt = Infinity) => {
      const calls: string[][] = [];
      let n = 7;
      const issues = new GithubIssues({ gh: async (a) => {
        calls.push(a);
        return calls.length >= failAt ? { code: 1, stdout: "", stderr: "boom" } : { code: 0, stdout: `https://github.com/o/r/issues/${++n}\n`, stderr: "" };
      } });
      const asked: string[] = [];
      githubIssuesTool({ requestDecision: (q: string) => (asked.push(q), { id: "q1" }) } as never, issues, { read: () => note }, "t1").run({ repo: "o/r", note: "n.md" });
      assert.match(asked[0]!, /o\/r[^]*A\. first\nB\. second$/);
      assert.equal(calls.length, 0);
      const filed: unknown[] = [];
      assert.equal(issues.resolve("other", true, () => undefined), undefined);
      await issues.resolve("q1", choice, (threadId, f) => filed.push(threadId, f));
      assert.equal(issues.resolve("q1", true, () => undefined), undefined);
      return { calls, filed };
    };
    assert.deepEqual(await run(false), { calls: [], filed: [] });
    const yes = await run(true);
    assert.deepEqual(yes.calls.map((c) => c.slice(0, 3)), [["issue", "create", "--repo"], ["issue", "create", "--repo"], ["issue", "edit", "8"]]);
    assert.equal(yes.calls[2]!.at(-1), "see #9 and #59\n```sh\n# B. not a heading\n#[test]\n```");
    assert.equal((yes.filed[1] as { ok: boolean }).ok, true);
    const half = (await run(true, 2)).filed[1] as { ok: boolean; created: { key: string }[]; notCreated: string[] };
    assert.deepEqual([half.ok, half.created.map((c) => c.key), half.notCreated], [false, ["A"], ["B"]]);
    // A heading with a number rewrites that issue and never makes a new one.
    const { parseIssues } = await import("../../src/github/issues.ts");
    const calls: string[][] = [];
    const issues = new GithubIssues({ gh: async (a) => (calls.push(a), { code: 0, stdout: "https://github.com/o/r/issues/68\n", stderr: "" }) });
    issues.stage("q2", { threadId: "t1", repo: "o/r", issues: parseIssues("# #68. new title\n\nsee #70\n") });
    let filed: { ok: boolean; created: { rewritten?: true }[] } | undefined;
    await issues.resolve("q2", true, (_threadId, f) => { filed = f; });
    assert.deepEqual(calls, [["issue", "edit", "68", "--repo", "o/r", "--title", "new title", "--body", "see #70"]]);
    assert.deepEqual([filed?.ok, filed?.created[0]?.rewritten], [true, true]);
  }
  passed = true;
} finally {
  await finish(passed);
}
