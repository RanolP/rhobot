// Checks: a repository is read only once it has been assessed. Run alone: node src/tools/github/github.check.ts.
import assert from "node:assert/strict";
import { finish } from "../../../scripts/check-light.ts";
import { githubTools } from "./index.ts";

let passed = false;
try {
  const granted = new Map<string, string>([["o/known", "ours"]]);
  const reads: unknown[][] = [];
  const read = (name: string, at = 0) => async (...a: string[]) => {
    if (a[at] === "o/broken") throw new Error("HTTP 500");
    if (!granted.has(a[at]!)) throw Object.assign(new Error("needs a grant"), { repo: a[at] });
    reads.push([name, ...a]);
    return name;
  };
  const tools = githubTools({
    reads: { tree: read("tree"), read: read("read"), search: read("search", 1), runs: read("runs") } as never,
    grants: { allowed: (repo: string) => granted.has(repo), grant: (repo: string, why: string) => { granted.set(repo, why); } } as never,
    repoOf: (repo) => repo.replace("https://github.com/", ""),
    unassessed: (error) => (error as { repo?: string }).repo,
  });
  const call = async (name: string, args: object) => { const tool = tools.find((t) => t.name === name); assert.ok(tool, name); return tool.run(args); };

  await assert.rejects(call("github_read", { repo: "o/new", path: "a.md" }), /^Error: o\/new has not been assessed yet/);
  await assert.rejects(call("github_read", { repo: "o/new", path: "a.md", trust: " " }), /not been assessed/, "an empty assessment is none");
  assert.equal(await call("github_read", { repo: "o/new", path: "a.md", trust: " a known author " }), "read");
  assert.equal(granted.get("o/new"), "a known author");
  await call("github_tree", { repo: "o/known", trust: "again" });
  assert.equal(granted.get("o/known"), "ours", "the first assessment stays");
  await call("github_search", { repo: "o/known", query: "q" });
  await call("github_runs", { repo: "o/known", branch: "main" });
  assert.deepEqual(reads.map((r) => r.slice(0, 3)), [["read", "o/new", "a.md"], ["tree", "o/known", undefined], ["search", "q", "o/known"], ["runs", "o/known", undefined]]);
  // Any other failure is told as it is.
  await assert.rejects(call("github_tree", { repo: "o/broken" }), /^Error: HTTP 500$/);
  passed = true;
} finally {
  await finish(passed);
}
