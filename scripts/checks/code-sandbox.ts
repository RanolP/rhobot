// Checks: code-sandbox, the code task's read rules under the real Seatbelt. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { listableParents } from "../../src/code/task-shell.ts";
import { miseShimsDir } from "../../src/config/commands.ts";
import { tmp, finish } from "../check-light.ts";

let passed = false;
try {
  // Regression caught: the folders above a worktree could not be listed, so bun ran with no environment and tests failed for want of PATH.
  if (existsSync("/usr/bin/sandbox-exec")) {
    const data = join(realpathSync(mkdtempSync(join(tmp, "code-sandbox-"))), "data");
    const dir = join(data, "code", "work", "ct_1");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(data, "secret.txt"), "hidden");
    const run = (open: string[], cmd: string, ...args: string[]) => {
      // As sandbox-runtime writes them: a plain path is a subpath, one with a set is an anchored regex.
      const regexes = open.map((p) => `(regex #"^${p.replace(/[.+()]/g, "\\$&")}$")`).join(" ");
      const profile = `(version 1)(allow default)(deny file-read* (subpath "${data}"))(allow file-read-metadata (subpath "${data}"))(allow file-read* (subpath "${dir}") ${regexes})`;
      return spawnSync("/usr/bin/sandbox-exec", ["-p", profile, cmd, ...args], { cwd: dir, encoding: "utf8", timeout: 20_000 });
    };
    const open = listableParents(dir, [data]);
    assert.notEqual(run([], "/bin/ls", data).status, 0, "without the entries the folders above are hidden");
    for (const parent of [data, join(data, "code"), join(data, "code", "work")]) assert.equal(run(open, "/bin/ls", parent).status, 0, `a code task lists ${parent}`);
    assert.notEqual(run(open, "/bin/cat", join(data, "secret.txt")).status, 0, "listing a folder does not open the files in it");
    // bun itself, where mise has installed it.
    const bun = join(miseShimsDir(), "..", "installs", "bun", "latest", "bin", "bun");
    if (existsSync(bun)) assert.equal(run(open, bun, "-e", "console.log(process.env.PATH ? 'path' : 'none')").stdout.trim(), "path", "bun keeps its environment in a worktree");
  }
  passed = true;
} finally {
  await finish(passed);
}
