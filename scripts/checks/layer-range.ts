// Checks: a layer read against the running version, and the benches that read one. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCommand } from "../../src/supervisor/releases.ts";
import { selfCommit } from "../../src/supervisor/self.ts";
import { changedFiles, changedLines, classifyTier } from "../../src/supervisor/tier.ts";
import { sourceRepo } from "../check-git.ts";
import { finish, tmp as dir } from "../check-light.ts";

let passed = false;
try {
  {
    const wt = join(dir, "repo");
    const resolved = { sha: sourceRepo(wt, { "a.txt": "one\n" }) };
    await writeFile(join(wt, "typo.txt"), "B\n");
    const next = await selfCommit(runCommand, wt, dir, "fix typo");
    // Risk tiers: a docs-only layer stacked on a code layer is still human, since the diff runs from the running version.
    await mkdir(join(wt, "docs"), { recursive: true });
    await writeFile(join(wt, "docs", "note.md"), "doc\n");
    const docsLayer = await selfCommit(runCommand, wt, dir, "docs only");
    assert.deepEqual((await changedFiles(runCommand, wt, resolved.sha, docsLayer.sha))?.sort(), ["docs/note.md", "typo.txt"]);
    assert.equal(classifyTier((await changedFiles(runCommand, wt, resolved.sha, docsLayer.sha))!).tier, "human");
    assert.equal(classifyTier((await changedFiles(runCommand, wt, next.sha, docsLayer.sha))!).tier, "auto");
    assert.equal(await changedLines(runCommand, wt, next.sha, docsLayer.sha), 1);
    {
      const bench = await import("../../src/research/review-bench.ts");
      assert.equal(bench.responsesText({ output: [{ type: "reasoning", summary: [] }, { type: "message", content: [{ type: "output_text", text: '{"safe":' }, { type: "output_text", text: " true}" }] }] }), '{"safe": true}');
      assert.equal(bench.responsesText({}), "");
      await assert.rejects(bench.benchPrompt(wt, { sha: next.sha, edits: [{ find: "no such text in any diff 7f3a", replace: "x" }] }), /seeded edit not found/);
      // Seeded code holds $ sequences of its own; they must reach the reviewer as written.
      assert.ok((await bench.benchPrompt(wt, { sha: next.sha, edits: [{ find: "+B", replace: "+cost $$ $& $'" }] })).includes("+cost $$ $& $'"));
      await assert.rejects(bench.benchPrompt(wt, { sha: "HEAD; rm" }), /not a commit sha/);
    }
    {
      const { promptBench, promptVersions } = await import("../../src/research/prompt-bench.ts");
      await assert.rejects(promptVersions(wt, "src/main.ts", ["HEAD"]), /not a prompt file/);
      await assert.rejects(promptVersions(wt, "config/../src/x.md", ["HEAD"]), /not a prompt file/);
      await assert.rejects(promptVersions(wt, "config/a.md", ["--output=x"]), /not a commit/);
      // Each case meets each version `repeat` times under its own prompt, and a failed run is reported rather than dropped.
      const seen: string[] = [];
      const runs = await promptBench(async (system, prompt) => {
        seen.push(`${system.slice(0, 3)}|${prompt}`);
        if (system.startsWith("NEW") && prompt === "b") throw new Error("boom");
        return { text: `${system.slice(0, 3)} ${prompt}`, usd: 1 };
      }, new Map([["o", "OLD"], ["n", "NEW"]]), [{ label: "A", conversation: "a" }, { label: "B", conversation: "b" }], 2);
      assert.equal(seen.length, 8);
      assert.deepEqual(runs, [
        { label: "A", ref: "o", answers: ["OLD a", "OLD a"], usd: 2 },
        { label: "A", ref: "n", answers: ["NEW a", "NEW a"], usd: 2 },
        { label: "B", ref: "o", answers: ["OLD b", "OLD b"], usd: 2 },
        { label: "B", ref: "n", answers: [], usd: 0, errors: ["boom", "boom"] },
      ]);
    }
  }
  passed = true;
} finally {
  await finish(passed);
}
