// Checks: memory folders linked to a repository of their own (real git).
// Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync as listDir, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { finish, tmp, together } from "../check-light.ts";

let passed = false;
try {
  // mr. A memory folder linked to its own repository: search still finds its concepts but never walks into .git, and
  // memory_repo refuses a prefix that is not one plain folder or that already holds notes (a clone would clobber them).
  {
    const { OkfMemory } = await import("../../src/memory/okf.ts");
    const { MemoryRepos } = await import("../../src/memory/repos.ts");
    const mem = new OkfMemory(join(tmp, "mr-memory"));
    mem.write("taste/device/mouse.md", { type: "device", title: "마우스" }, "휠 step");
    mkdirSync(join(tmp, "mr-memory", "taste", ".git"), { recursive: true });
    writeFileSync(join(tmp, "mr-memory", "taste", ".git", "trap.md"), "---\ntype: note\n---\n휠 step");
    assert.deepEqual(mem.search("휠").map((h) => h.path), ["taste/device/mouse.md"]);
    // A folder listing finds every note under it whatever its wording, and skips .git like search does.
    mem.write("taste/device/keyboard.md", { type: "device", title: "키보드", basis: "told" }, "축");
    assert.deepEqual(mem.list("taste/device/").map((h) => [h.path, h.basis]), [["taste/device/keyboard.md", "told"], ["taste/device/mouse.md", undefined]]);
    assert.deepEqual(mem.list("taste/").map((h) => h.path), ["taste/device/keyboard.md", "taste/device/mouse.md"]);
    assert.deepEqual(mem.list("nowhere/"), []);
    assert.throws(() => mem.list("taste/device"), /ending in/);
    assert.throws(() => mem.list("../"), /inside the memory/);
    const calls: string[][] = [];
    const repos = new MemoryRepos(mem.root, { gh: async (a) => (calls.push(a), { code: 0, stdout: "", stderr: "" }), git: async () => ({ code: 0, stdout: "", stderr: "" }) });
    for (const bad of ["../out", "a/../b", "a//b", "/a"]) await assert.rejects(repos.link(bad, "me/x"), /lowercase names/);
    mkdirSync(join(tmp, "mr-memory", "full"), { recursive: true });
    writeFileSync(join(tmp, "mr-memory", "full", "n.md"), "x");
    await assert.rejects(repos.link("full", "me/x"), /already has files/);
    assert.equal(calls.length, 0);
    await assert.rejects(repos.push("nolink", "m"), /not linked/);
    // A shipped code task pushed to the linked repo, and the memory clone had no way to take it in: pull rebases local
    // commits onto the remote, keeps uncommitted notes (autostash) and never signs (no gpg reachable here).
    await assert.rejects(repos.pull("nolink"), /not linked/);
    const gitCalls: string[][] = [];
    let head = 0;
    const pulling = new MemoryRepos(mem.root, { git: async (a) => (gitCalls.push(a), { code: 0, stdout: a[0] === "rev-parse" ? `sha${head++}\n` : " 3 files changed", stderr: "" }) });
    assert.match(await pulling.pull("taste"), /Pulled sha0\.\.sha1/);
    assert.ok(gitCalls.some((a) => a.join(" ") === "-c commit.gpgsign=false pull --rebase --autostash"));
    // A linked folder moves with its .git, never into one that is there, and its old name still reaches the repository.
    mem.write("personal/x/a.md", { type: "note" }, "a");
    assert.throws(() => mem.move([{ from: "taste/", to: "personal/x/" }]), /its own repository/);
    assert.ok(existsSync(join(mem.root, "taste/device/mouse.md")));
    mem.move([{ from: "taste/", to: "personal/taste/" }]);
    assert.ok(existsSync(join(mem.root, "personal/taste/.git/trap.md")));
    assert.ok(!existsSync(join(mem.root, "taste")));
    const cwds: string[] = [];
    const { memoryRepoTool } = await import("../../src/threads/note-tools.ts");
    const tool = memoryRepoTool(new MemoryRepos(mem.root, { git: async (_a, cwd) => (cwds.push(cwd), { code: 0, stdout: "", stderr: "" }) }), mem);
    for (const prefix of ["taste", "personal/taste"]) await tool.run({ action: "status", prefix });
    assert.deepEqual([...new Set(cwds)], [join(mem.root, "personal/taste")]);
    // A code project's repository is made without a memory folder; one linked by mistake is let go with its notes kept,
    // but not while a commit is only in the clone (real git, since the refusal rests on what rev-list says).
    const made: string[][] = [];
    const creating = memoryRepoTool(new MemoryRepos(mem.root, { gh: async (a) => (made.push(a), { code: 0, stdout: "", stderr: "" }) }), mem);
    assert.throws(() => creating.run({ action: "create", repo: "me/code", prefix: "projects/code" }), /leave prefix out/);
    await creating.run({ action: "create", repo: "me/code" });
    assert.deepEqual(made, [["repo", "create", "me/code", "--private", "--add-readme"]]);
    assert.ok(!existsSync(join(mem.root, "projects")));
    const { bareRepo, cloneRepo, commitAll, git, setRef } = await import("../check-git.ts");
    /** A folder linked to a remote of its own, with a commit the remote lacks. */
    const link = (name: string) => {
      const [linked, remote] = [join(mem.root, "projects", name), join(tmp, `${name}.git`)];
      cloneRepo(remote, linked, bareRepo(remote, {}));
      const sha = commitAll(linked, "a", { "n.md": "x" });
      return { linked, remote, sha, unlink: () => new MemoryRepos(mem.root).unlink(`projects/${name}`) };
    };
    await together(
      async () => {
        const { linked, unlink } = link("ahead");
        await assert.rejects(unlink(), /1 commit\(s\) that are not on the remote/);
        assert.ok(existsSync(join(linked, ".git")));
        await git(["push", "-q", "origin", "main"], linked);
        await unlink();
        assert.deepEqual(listDir(linked), ["n.md"]);
      },
      async () => {
        // Pushed once, then gone from the remote: the clone's own origin/main still says it is there.
        const { linked, remote, sha, unlink } = link("gone");
        setRef(linked, "refs/remotes/origin/main", sha);
        rmSync(join(remote, "refs/heads/main"));
        await assert.rejects(unlink(), /2 commit\(s\) that are not on the remote/);
      },
      async () => {
        const { linked, remote, unlink } = link("away");
        rmSync(remote, { recursive: true });
        await assert.rejects(unlink(), /git fetch/);
        assert.ok(existsSync(join(linked, ".git")));
      },
    );
    // The first line of git status keeps its empty index column: " M" (unstaged) must not read as "M" (staged).
    const unstaged = new MemoryRepos(mem.root, { git: async (a) => ({ code: 0, stdout: a[0] === "status" ? " M a.md\n M b.md\n" : "0\n", stderr: "" }) });
    assert.equal(await unstaged.status("personal/taste"), " M a.md\n M b.md\nunpushed commits: 0");
  }

  passed = true;
} finally {
  await finish(passed);
}
