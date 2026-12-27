// Checks: the agent's GitHub reads, which repositories and network hosts are granted. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  // bt2. Regression caught: the agent's GitHub reads issue anything but a GET, let a path escape the contents endpoint (.. segments) or a malformed repo through, fail to decode base64 file text, dump binary files, or lose the directory/tree listing.
  {
    const { GithubReads } = await import("../../src/github/reads.ts");
    const calls: string[][] = [];
    const answers: Record<string, unknown> = {
      "repos/o/r": { default_branch: "main" },
      "repos/o/r/git/trees/main": { tree: [{ path: "docs", type: "tree" }, { path: "docs/frev.md", type: "blob", size: 5 }, { path: "src/a.ts", type: "blob", size: 9 }] },
      "repos/o/r/contents/docs/frev.md": { type: "file", encoding: "base64", content: Buffer.from("헬로 frev").toString("base64") },
      "repos/o/r/contents/docs?ref=dev": [{ name: "frev.md", type: "file", size: 5 }, { name: "img", type: "dir" }],
      "repos/o/r/contents/bin": { type: "file", encoding: "base64", content: Buffer.from([1, 0, 2]).toString("base64") },
      "search/code": { total_count: 1, items: [{ path: "docs/frev.md", repository: { full_name: "o/r" } }] },
    };
    const reads = new GithubReads({
      gh: async (args) => {
        calls.push(args);
        const endpoint = args[3] ?? "";
        return endpoint in answers ? { code: 0, stdout: JSON.stringify(answers[endpoint]), stderr: "" } : { code: 1, stdout: "", stderr: "HTTP 404: Not Found" };
      },
    });
    const tree = await reads.tree("https://github.com/o/r.git", undefined, "docs");
    assert.match(tree, /o\/r@main under docs\/: 2 entries/);
    assert.ok(tree.includes("docs/frev.md  (5 B)") && !tree.includes("src/a.ts"));
    assert.equal(await reads.read("o/r", "/docs/frev.md"), "헬로 frev");
    assert.match(await reads.read("o/r", "docs", "dev"), /directory, 2 entries\)\nfrev.md {2}\(5 B\)\nimg\//);
    assert.match(await reads.read("o/r", "bin"), /binary/);
    // A failed run answers with the step and the error itself, not the cleanup lines GitHub writes after it.
    const runReads = new GithubReads({
      gh: async (args) => {
        const e = args[3] ?? "";
        const run = { id: 7, name: "Preview", head_branch: "feat", head_sha: "1234567890", conclusion: "failure", created_at: "2026-01-01T00:00:00Z", display_title: "t" };
        const text = e === "repos/o/r/actions/runs/7" ? JSON.stringify(run)
          : e === "repos/o/r/actions/runs/7/jobs" ? JSON.stringify({ jobs: [{ id: 1, name: "lint", conclusion: "success" }, { id: 2, name: "build", conclusion: "failure", steps: [{ name: "Install", conclusion: "success" }, { name: "Build", conclusion: "failure" }] }, { id: 3, name: "old", conclusion: "cancelled" }] })
          : e === "repos/o/r/actions/jobs/2/logs" ? "2026-01-01T00:00:00.123Z \u001b[31mTS2322 bad type\u001b[0m\n2026-01-01T00:00:01.123Z ##[error]Process completed with exit code 1.\n2026-01-01T00:00:02.123Z Cleaning up orphan processes"
          : undefined;
        // As gh does: a body with escape sequences is refused unless the call allows them.
        if (text?.includes("\u001b") && !args.includes("--allow-escape-sequences")) return { code: 1, stdout: "", stderr: "the response contains terminal escape sequences" };
        return text === undefined ? { code: 1, stdout: "", stderr: "HTTP 410: Gone" } : { code: 0, stdout: text, stderr: "" };
      },
    });
    const failed = await runReads.runs("o/r", 7);
    assert.ok(failed.includes("- lint: success") && failed.includes("stopped at: Build") && failed.includes("  | TS2322 bad type\n  | ##[error]Process completed"), failed);
    assert.ok(!failed.includes("Cleaning up") && failed.includes("no log: ") && failed.includes("410"), failed);
    assert.match(await reads.search("frev", "o/r"), /1 result\(s\) for frev repo:o\/r\no\/r {2}docs\/frev.md/);
    assert.ok(!(await reads.search("frev", "o/r")).includes("incomplete"));
    // A search GitHub cut short (incomplete_results) must not read as the whole answer: "not found" there is not "absent".
    answers["search/code"] = { total_count: 1, incomplete_results: true, items: [{ path: "docs/frev.md", repository: { full_name: "o/r" } }] };
    assert.match(await reads.search("frev", "o/r"), /incomplete/);
    answers["search/code"] = { total_count: 1, items: [{ path: "docs/frev.md", repository: { full_name: "o/r" } }] };
    await assert.rejects(reads.read("o/r", "docs/../../../user"), /"\.\." segments/);
    // Regression caught: "." (the root, as a shell names it) was refused.
    answers["repos/o/r/contents/"] = [{ name: "docs", type: "dir" }];
    assert.match(await reads.read("o/r", "."), /directory, 1 entries\)\ndocs\//);
    assert.equal(await reads.read("o/r", "./docs/frev.md"), "헬로 frev");
    await assert.rejects(reads.read("o/r --method POST", "x"), /owner\/name/);
    await assert.rejects(reads.read("o/r", "missing"), /exited 1: HTTP 404/);
    assert.ok(calls.every((a) => a[0] === "api" && a[1] === "--method" && a[2] === "GET"));
    assert.ok(calls.find((a) => a[3] === "search/code")?.includes("q=frev repo:o/r"));

    // Per-repo grants: nothing reaches gh for an unallowed repo, search must stay inside one allowed repo, and a grant survives a restart.
    const { GithubGrants } = await import("../../src/github/grants.ts");
    const { GithubGrantNeeded } = await import("../../src/github/reads.ts");
    const grantFile = join(tmp, "github-grants.json");
    const grants = new GithubGrants(grantFile);
    const gated = new GithubReads({ gh: async (args) => { calls.push(args); const e = args[3] ?? ""; return e in answers ? { code: 0, stdout: JSON.stringify(answers[e]), stderr: "" } : { code: 1, stdout: "", stderr: "404" }; }, allowed: (r) => grants.allowed(r) });
    const before = calls.length;
    await assert.rejects(gated.read("O/R", "docs/frev.md"), (e: unknown) => e instanceof GithubGrantNeeded && e.repo === "O/R");
    await assert.rejects(gated.search("frev"), /name the repo/);
    assert.equal(calls.length, before);
    grants.stage("req-1", "O/R");
    assert.equal(grants.pendingFor("o/r"), "req-1");
    assert.equal(grants.resolve("other", true), undefined);
    assert.equal(grants.resolve("req-1", false), "o/r");
    assert.equal(grants.allowed("o/r"), false);
    grants.stage("req-2", "o/r");
    grants.resolve("req-2", true);
    const reloaded = new GithubGrants(grantFile);
    assert.ok(reloaded.allowed("O/r") && reloaded.pendingFor("o/r") === undefined);
    assert.equal(await gated.read("o/r", "docs/frev.md"), "헬로 frev");
    await assert.rejects(gated.search("frev org:other", "o/r"), /qualifier/);
    await assert.rejects(gated.read("o/other", "x"), GithubGrantNeeded);
    // A self-assessed grant (no user question) allows the repo and keeps its reason across a restart.
    grants.grant("O/Other", "the user's own repo, named in the task");
    const reread = new GithubGrants(grantFile);
    assert.ok(reread.allowed("o/other") && reread.allowed("o/r"));
    assert.equal(reread.reason("o/OTHER"), "the user's own repo, named in the task");
    assert.equal(reread.reason("o/r"), undefined);

    // Per-repo sandbox domains: bad hosts are refused, widening applies only on approval, narrowing at once, and the list survives a restart.
    const { RepoNetwork, sandboxNetwork } = await import("../../src/code/network.ts");
    const netFile = join(tmp, "code-network.json");
    const net = new RepoNetwork(netFile);
    assert.throws(() => net.missing("o/r", ["https://x.com/path"]), /not a domain/);
    assert.throws(() => net.missing("o/r", ["com"]), /not a domain/);
    assert.throws(() => net.missing("o/r", ["*"]), /not a domain/);
    assert.deepEqual(net.missing("O/R", ["NPM.Corp.com", "*.corp.com", "npm.corp.com"]), ["npm.corp.com", "*.corp.com"]);
    net.stage("n-1", "O/R", ["npm.corp.com"]);
    assert.deepEqual(net.resolve("n-1", false), { repo: "o/r", domains: ["npm.corp.com"] });
    assert.deepEqual(net.domains("o/r"), []);
    net.stage("n-2", "o/r", ["npm.corp.com", "*.corp.com"]);
    assert.equal(net.resolve("other", true), undefined);
    net.resolve("n-2", true);
    assert.deepEqual(new RepoNetwork(netFile).domains("O/r"), ["npm.corp.com", "*.corp.com"]);
    assert.deepEqual(net.missing("o/r", ["npm.corp.com", "api.corp.com"]), ["api.corp.com"]);
    assert.deepEqual(net.remove("o/r", ["*.corp.com"]), ["npm.corp.com"]);
    net.remove("o/r", ["npm.corp.com"]);
    assert.deepEqual(net.list(), {});
    // localhost opens local ports for the repo that lists it and never becomes a domain; a port is not an entry.
    assert.deepEqual(net.missing("o/r", ["localhost"]), ["localhost"]);
    assert.throws(() => net.missing("o/r", ["localhost:3000"]), /not a domain/);
    assert.deepEqual(sandboxNetwork(["a.com"], ["localhost", "b.com"]), { allowedDomains: ["a.com", "b.com"], allowLocalBinding: true });
    assert.deepEqual(sandboxNetwork(["a.com"], ["b.com"]), { allowedDomains: ["a.com", "b.com"] }, "local ports stay shut for a repo that did not ask");
    // file-watch opens only the FSEvents service, never becomes a domain, and does not come along with localhost (above).
    assert.deepEqual(net.missing("o/r", ["file-watch"]), ["file-watch"]);
    assert.deepEqual(sandboxNetwork(["a.com"], ["file-watch"]), { allowedDomains: ["a.com"], allowMachLookup: ["com.apple.FSEvents"] });
  }
  passed = true;
} finally {
  await finish(passed);
}
