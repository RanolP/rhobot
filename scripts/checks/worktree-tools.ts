// Checks: code_run's allowlist and the tools on the agent's own worktree. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import type { AgentTools } from "../../src/threads/agent-thread.ts";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  // w2. Regression caught: code_run reaches a tool outside its read-only allowlist, or stops chaining tool calls.
  {
    const { toolCatalog, CODE_RUN_TOOLS } = await import("../../src/threads/tools.ts");
    const mem = new (await import("../../src/memory/okf.ts")).OkfMemory(join(tmp, "code-run-mem"));
    mem.write("notes/a.md", { type: "note" }, "alpha body");
    const cat = toolCatalog({ tools: {} as AgentTools, deps: { memory: mem } });
    const run = cat.find((t) => t.name === "code_run")!;
    assert.ok(run && !CODE_RUN_TOOLS.has("send_message") && !CODE_RUN_TOOLS.has("memory_write"));
    const out = (await run.run({ code: "const r = await tools.recall({source:'memory',path:'notes/a.md'}); return String(r).includes('alpha');" })) as { value: unknown };
    assert.equal(out.value, true, JSON.stringify(out));
    const denied = (await run.run({ code: "return typeof tools.send_message + typeof tools.memory_write;" })) as { value: unknown };
    assert.equal(denied.value, "undefinedundefined");
    // Regression caught: the git tool accepts a writing flag, or stops reading the worktree. A repository of its own, not this
    // checkout: asking git about the checkout would run this file again for every change in it.
    const repo = join(tmp, "repo");
    execFileSync("git", ["init", "-q", repo]);
    const gitCat = toolCatalog({ tools: {} as AgentTools, deps: { deploy: { worktree: repo, run: async () => ({ sha: "", committed: false, approvalRequest: "" }) } } });
    const git = gitCat.find((t) => t.name === "git")!;
    assert.ok(git && CODE_RUN_TOOLS.has("git"));
    assert.ok(String(await git.run({ command: "rev-parse", args: ["--is-inside-work-tree"] })).includes("true"));
    await assert.rejects(async () => git.run({ command: "log", args: ["--output=/tmp/x"] }), /not allowed/);
    await assert.rejects(async () => git.run({ command: "branch", args: ["newbranch"] }), /only listing/);
    assert.ok(!cat.some((t) => t.name === "git"), "git needs a worktree");
    // Regression caught: self_move loses or changes a line, moves by a stale line number, or writes outside the source directories.
    {
      const { linkSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } = await import("node:fs");
      const wt = mkdtempSync(join(tmp, "move-"));
      for (const d of ["src", "node_modules"]) mkdirSync(join(wt, d));
      symlinkSync(join(wt, "node_modules"), join(wt, "src", "out"));
      const read = (f: string) => readFileSync(join(wt, f), "utf8");
      writeFileSync(join(wt, "src/a.ts"), "one\n  two `\\n${x}`\r\nthree\nfour");
      writeFileSync(join(wt, "src/b.ts"), "head");
      // A second name of the same file, as src/A.ts is on a case-insensitive disk.
      linkSync(join(wt, "src/a.ts"), join(wt, "src/same.ts"));
      const move = toolCatalog({ tools: {} as AgentTools, deps: { deploy: { worktree: wt, run: async () => ({ sha: "", committed: false, approvalRequest: "" }) } } }).find((t) => t.name === "self_move")!;
      const args = { from: "src/a.ts", to: "src/new.ts", start: 2, end: 3, first: "two", last: "three" };
      for (const [bad, why] of [[{ first: "three" }, /line 2 begins/], [{ end: 9 }, /not in/], [{ to: "package.json" }, /not under/], [{ to: "src/out/x.ts" }, /not under/], [{ to: "../x.ts" }, /not under/], [{ to: "src/a.ts" }, /same file/], [{ to: "src/same.ts" }, /same file/]] as const) await assert.rejects(async () => move.run({ ...args, ...bad }), why);
      assert.equal(read("src/a.ts"), "one\n  two `\\n${x}`\r\nthree\nfour", "a refusal writes nothing");
      assert.deepEqual(await move.run(args), { moved: 2, to_line: 1 });
      assert.deepEqual([read("src/a.ts"), read("src/new.ts")], ["one\nfour", "  two `\\n${x}`\r\nthree\n"]);
      assert.deepEqual(await move.run({ from: "src/a.ts", to: "src/b.ts", start: 2, end: 2, first: "four", last: "four" }), { moved: 1, to_line: 2 });
      assert.deepEqual([read("src/a.ts"), read("src/b.ts")], ["one\n", "head\nfour\n"]);
      // A draft in a scratch folder can be moved in, but nothing is moved out to one.
      mkdirSync(join(wt, ".tmp-x"));
      writeFileSync(join(wt, ".tmp-x/d.js"), "draft\n");
      await assert.rejects(async () => move.run({ from: "src/b.ts", to: ".tmp-x/e.js", start: 1, end: 1, first: "head", last: "head" }), /not under/);
      assert.deepEqual(await move.run({ from: ".tmp-x/d.js", to: "src/d.js", start: 1, end: 1, first: "draft", last: "draft" }), { moved: 1, to_line: 1 });
      assert.deepEqual([read(".tmp-x/d.js"), read("src/d.js")], ["", "draft\n"]);
    }
    // Regression caught: self_rm leaves the agent's own new file stuck in the worktree, loses its text, or deletes an ignored file.
    {
      const { existsSync, mkdtempSync, writeFileSync } = await import("node:fs");
      const { execFileSync } = await import("node:child_process");
      const wt = mkdtempSync(join(tmp, "rm-"));
      const inWt = (...args: string[]) => execFileSync("git", args, { cwd: wt, encoding: "utf8" });
      inWt("init", "-q");
      for (const [f, text] of [[".gitignore", "secret\n"], ["old.ts", "old\n"], ["new.ts", "new\n"], ["secret", "s\n"]] as const) writeFileSync(join(wt, f), text);
      inWt("add", ".gitignore", "old.ts");
      const remove = toolCatalog({ tools: {} as AgentTools, deps: { deploy: { worktree: wt, run: async () => ({ sha: "", committed: false, approvalRequest: "" }) } } }).find((t) => t.name === "self_rm")!;
      await assert.rejects(async () => remove.run({ paths: ["new.ts", "secret"] }), /git ignores secret/);
      assert.ok(existsSync(join(wt, "new.ts")) && existsSync(join(wt, "secret")), "a refusal removes nothing");
      const out = (await remove.run({ paths: ["old.ts", "new.ts"] })) as { removed: string[]; saved: Record<string, string> };
      assert.deepEqual([out.removed, Object.keys(out.saved), existsSync(join(wt, "old.ts")), existsSync(join(wt, "new.ts"))], [["old.ts", "new.ts"], ["new.ts"], false, false]);
      assert.equal(inWt("show", out.saved["new.ts"]!), "new\n");
    }
  }
  passed = true;
} finally {
  await finish(passed);
}
