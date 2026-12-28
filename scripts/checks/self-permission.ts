// Checks: which files the self-edit tools may touch. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { insideDir } from "../../src/supervisor/inside-dir.ts";
import { selfToolPermission } from "../../src/supervisor/file-permission.ts";
import { finish } from "../check-light.ts";

let passed = false;
try {
  // Regression caught: the file-tool path check lets a path outside the self worktree through.
  {
    const wt = "/home/u/rhobot/self/threads/t1";
    assert.deepEqual([insideDir(wt, join(wt, "src/x.ts")), insideDir(wt, "/etc/passwd"), insideDir(wt, join(wt, "../escape")), insideDir(wt, `${wt}-other/x`)], [true, false, false, false]);
    // The agent may only Edit or Write inside the worktree: not .git, not a path the SDK flagged (symlink), not Glob outside.
    const allowed = (name: string, input: Record<string, unknown>, blocked?: string) => selfToolPermission(wt, name, input, blocked).behavior;
    assert.deepEqual(
      [allowed("Edit", { file_path: join(wt, "src/x.ts") }), allowed("Write", { file_path: join(wt, ".git") }), allowed("Write", { file_path: join(wt, "link") }, "/etc/passwd"), allowed("Glob", { pattern: "/Users/*/.ssh/*", path: wt }), allowed("Read", { file_path: "/etc/passwd" }), allowed("Write", { file_path: "/tmp/x" })],
      ["allow", "deny", "deny", "deny", "deny", "deny"],
    );
    // A tool result the SDK spilled to a file (too large for the context) stays readable; nothing else under projects is.
    const projects = "/home/u/.claude/projects";
    const spill = (name: string, path: string) => selfToolPermission(wt, name, { file_path: path, path }, undefined, projects).behavior;
    assert.deepEqual(
      [spill("Read", `${projects}/slug/sess/tool-results/abc.txt`), spill("Grep", `${projects}/slug/sess/tool-results`), spill("Read", `${projects}/slug/sess.jsonl`), spill("Read", `${projects}/slug/tool-results/../../../.ssh/id`), spill("Glob", `${projects}/slug/sess/tool-results`), spill("Write", `${projects}/slug/sess/tool-results/x.txt`)],
      ["allow", "allow", "deny", "deny", "deny", "deny"],
    );
    // A web chat attachment (under the uploads dir) is readable, nothing else there is writable and nothing outside it opens.
    const up = "/home/u/rhobot/uploads";
    const attach = (name: string, path: string) => selfToolPermission(wt, name, { file_path: path, path }, undefined, projects, up).behavior;
    assert.deepEqual(
      [attach("Read", `${up}/2026-a.png`), attach("Write", `${up}/x.png`), attach("Read", `${up}/../memory/x.md`), attach("Glob", up)],
      ["allow", "deny", "deny", "deny"],
    );
  }
  passed = true;
} finally {
  await finish(passed);
}
