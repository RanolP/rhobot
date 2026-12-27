// Checks: runner (scripts/check-runner.ts picks which check files a change reaches). Run alone: node scripts/checks/runner.ts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { changedSince, FIXTURE, modulesNamed, reaching, readsWholeTree, runOne, selectChecks, srcGraph } from "../check-runner.ts";

// Regression caught: a change skipped a check file that reaches it through another module, a change the import graph
// cannot see (config, package.json, the fixture's modules, a check reading the whole tree) ran only some files, or an
// unknown base ran nothing.
{
  const graph = new Map<string, string[]>([
    ["src/a.ts", ["src/b.ts"]],
    ["src/b.ts", ["src/c.ts"]],
    ["src/c.ts", []],
    ["src/d.ts", []],
    ["src/fx.ts", []],
  ]);
  assert.deepEqual([...reaching(["src/c.ts"], graph)].sort(), ["src/a.ts", "src/b.ts", "src/c.ts"]);
  const files = new Map([
    [FIXTURE, `import { X } from "../../src/fx.ts";`],
    ["one.ts", `import { A } from "../../src/a.ts";`],
    ["two.ts", `const { D } = await import("../../src/d.ts");`],
    ["three.ts", `const root = fileURLToPath(new URL("../..", import.meta.url)); readFile(join(root, "src/nothing.ts"));`],
  ]);
  const pick = (changed: string[] | undefined) => selectChecks(files, changed, graph).names;
  const all = ["one.ts", "three.ts", "two.ts"];
  assert.deepEqual(pick(["src/c.ts"]), ["one.ts", "three.ts"]); // through b and a; three reads the whole tree
  assert.deepEqual(pick(["src/d.ts"]), ["three.ts", "two.ts"]); // a dynamic import counts
  assert.deepEqual(pick(["scripts/checks/two.ts"]), ["two.ts"]); // an edited check file runs itself only
  assert.deepEqual(pick(["src/fx.ts"]), all); // the fixture runs in every file
  for (const f of ["config/agent-thread.md", "package.json", "scripts/check-runner.ts", `scripts/checks/${FIXTURE}`, "src/panel/app/x.css"]) assert.deepEqual(pick([f, "src/d.ts"]), all, f);
  assert.deepEqual(pick(undefined), all);
  assert.deepEqual(pick([]), all);
  assert.ok(selectChecks(files, ["src/c.ts"], graph).why.includes("2/3"));
  assert.deepEqual([...modulesNamed(`from "../../src/x/y.ts"; "src/z.tsx"`)].sort(), ["src/x/y.ts", "src/z.tsx"]);
  assert.equal(readsWholeTree(files.get("three.ts") ?? ""), true);
  // Regression caught: type-only imports, erased before a file runs, tied nearly every change to every check file. One that
  // also brings a value in still counts.
  assert.deepEqual([...modulesNamed(`import type { X } from "../../src/x.ts";\nimport { type Y, y } from "../../src/y.ts";`)], ["src/y.ts"]);
  const root = mkdtempSync(join(tmpdir(), "rhobot-graph-"));
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src/a.ts"), `import type { B } from "./b.ts";\nexport type { D } from "./d.ts";\nimport { type C, c } from "./c.ts";\n`);
    assert.deepEqual(srcGraph(root).get("src/a.ts"), ["src/c.ts"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// The real tree: the graph sees src's relative imports, and every check file ends through the fixture's finish (its
// leak check on logs and its teardown), so none passes without them.
{
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const graph = srcGraph(root);
  assert.ok(graph.get("src/supervisor/supervisor.ts")?.includes("src/supervisor/releases.ts"), "src import graph reads relative imports");
  const dir = fileURLToPath(new URL(".", import.meta.url));
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".ts") && n !== FIXTURE && n !== "runner.ts")) {
    assert.match(readFileSync(dir + f, "utf8"), /await finish\(passed\)/, `${f} must end with the fixture's finish(passed)`);
  }
}

// Regression caught: in a worktree behind the running version, files others had deployed since counted as its own change and
// pulled in their checks.
{
  const root = mkdtempSync(join(tmpdir(), "rhobot-since-"));
  try {
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" }).trim();
    const commit = (file: string) => (writeFileSync(join(root, file), file), git("add", "-A"), git("commit", "-q", "-m", file));
    git("init", "-q", "-b", "good");
    commit("base.ts");
    git("switch", "-q", "-c", "mine");
    commit("committed.ts");
    git("switch", "-q", "good");
    commit("others.ts");
    git("switch", "-q", "mine");
    writeFileSync(join(root, "base.ts"), "edited");
    writeFileSync(join(root, "new.ts"), "untracked");
    assert.deepEqual(changedSince(root, "good")?.sort(), ["base.ts", "committed.ts", "new.ts"]);
    assert.equal(changedSince(root, "nowhere"), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// Regression caught: a check that passed but left a timer running held self_check and the deploy gate for hours.
{
  const dir = mkdtempSync(join(tmpdir(), "rhobot-runner-"));
  try {
    writeFileSync(join(dir, "leak.ts"), `console.log("asserted"); setTimeout(() => {}, 20_000);`);
    writeFileSync(join(dir, "fine.ts"), `console.log("asserted");`);
    const [leak, fine] = await Promise.all([runOne(dir, "leak.ts", 2_000), runOne(dir, "fine.ts")]);
    assert.ok(leak.code === 1 && leak.ms < 10_000 && /asserted[\s\S]*still running after 2s/.test(leak.output), JSON.stringify(leak));
    assert.equal(fine.code, 0, fine.output);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
console.log("check runner: ok");
