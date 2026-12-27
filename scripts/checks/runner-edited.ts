// Checks: a file edited while the checks run (scripts/check-runner.ts). Run alone: node scripts/checks/runner-edited.ts.
import assert from "node:assert/strict";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { finish, tmp } from "../check-light.ts";
import { checkAll } from "../check-runner.ts";

let passed = false;
try {
  // Regression caught: the pass of a check that had read the text before was kept for the text after, so what was edited
  // while self_check ran was never checked: only a file the check itself read was looked at, not what a program it started did.
  const root = join(tmp, "edited");
  const at = (path: string) => `new URL("../../${path}", import.meta.url)`;
  const edit = (path: string) => `import { writeFileSync } from "node:fs"; writeFileSync(${at(path)}, "export const t = 2;");`;
  const start = `import { execFileSync } from "node:child_process"; import { fileURLToPath } from "node:url";`;
  const files: Record<string, string> = {
    "src/tool.ts": `import "./in-tool.ts";`,
    "src/in-tool.ts": "export const t = 1;",
    "src/read.ts": "export const t = 1;",
    "docs/read.md": "",
    "scripts/checks/closure.ts": `${start} ${edit("src/in-tool.ts")} execFileSync("/bin/cat", [fileURLToPath(${at("src/tool.ts")})]);`,
    "scripts/checks/file.ts": `import "../../src/read.ts"; ${edit("src/read.ts")}`,
    "scripts/checks/quiet.ts": "export {};",
    "scripts/checks/tree.ts": `${start} ${edit("docs/read.md")} execFileSync("/bin/ls", { cwd: fileURLToPath(${at("docs")}) });`,
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
    utimesSync(join(root, path), 1, 1);
  }
  const run = () => checkAll(join(root, "scripts/checks"), join(root, ".tmp-cache"), 1000, 1);
  const first = await run();
  assert.deepEqual([first.code, first.ran.length], [0, 4], first.output);
  assert.deepEqual((await run()).ran, ["closure.ts", "file.ts", "tree.ts"]);
  passed = true;
} finally {
  await finish(passed);
}
