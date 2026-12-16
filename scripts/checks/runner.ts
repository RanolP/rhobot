// Checks: runner (scripts/check-runner.ts picks which check files a change reaches). Run alone: node scripts/checks/runner.ts.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { FIXTURE, modulesNamed, reaching, readsWholeTree, selectChecks, srcGraph } from "../check-runner.ts";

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
console.log("check runner: ok");
