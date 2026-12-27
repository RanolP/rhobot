// Checks: notes and GitHub: linked memory folders (real git), issues drafted in a note, notes and playlists taken in.
// Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync as listDir, readFileSync as readText, writeFileSync } from "node:fs";
import { join } from "node:path";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  // yp. A playlist taken into the music library: a song there is found whichever way its note writes the video id, a line
  // leaves the playlist only when its song and its backup are on disk, and what cannot be read stays.
  {
    const { OkfMemory } = await import("../../src/memory/okf.ts");
    const { importPlaylist, emptyPlaylist, createMix, slug } = await import("../../src/music/playlist.ts");
    const mem = new OkfMemory(join(tmp, "yp-memory"));
    const dir = join(mem.root, "personal/taste/music");
    mkdirSync(dir, { recursive: true });
    const old = (name: string, id: string, state: string) => writeFileSync(join(dir, `${name}.md`), `---\ntype: music\ntitle: ${name}\nstate: ${state}\nproviders:\n- vocadb: 1\n- youtube: ${id}\ntags:\n- music\n---\n\n# ${name}\n`);
    old("seeded", "-aaaaaaaaaa", "seeded");
    old("dropped", "bbbbbbbbbbb", "dropped");
    old("same-name", "ccccccccccc", "seeded");
    const row = (n: number, id: string, title: string, playable = true) => ({ set: `S${n}`, id, title, channel: "채널", seconds: 65, playable });
    let rows = [row(0, "-aaaaaaaaaa", "x"), row(1, "bbbbbbbbbbb", "x"), row(2, "ddddddddddd", "Same: Name!"), row(3, "ddddddddddd", "Same: Name!"), row(4, "eeeeeeeeeee", "\u3164 "), row(5, "fffffffffff", "[비공개 동영상]", false), row(6, "ggggggggggg", "강의"), row(7, "hhhhhhhhhhh", "나쁜 제목")];
    let made: string[] = [];
    const lists = { read: async () => (made.length > 0 ? made.map((id, i) => row(i, id, id)) : [...rows]), remove: async (_l: string, sets: string[]) => { rows = rows.filter((r) => !sets.includes(r.set)); }, create: async (_t: string, ids: string[]) => { made = ids; return "PLnew"; } };
    const refuse = (_p: string, c: { title?: string }) => { if (c.title === "나쁜 제목") throw new Error("no"); };
    assert.deepEqual((await emptyPlaylist(mem, lists, "PLx", 9)).removed, []);
    const done = await importPlaylist(mem, lists, "PLx", new Set(["ggggggggggg"]), refuse);
    assert.deepEqual([done.added.map((r) => r.set), done.activated, done.already, done.unavailable, done.refused.length], [["S2", "S4"], 1, 2, 1, 1]);
    assert.match(mem.read("personal/taste/music/seeded.md"), /state: "active"[^]*\n- youtube: -aaaaaaaaaa\n/);
    assert.match(mem.read("personal/taste/music/dropped.md"), /state: dropped/);
    assert.match(mem.read("personal/taste/music/same-name-ddddddddddd.md"), /title: "Same: Name!"[^]*state: "active"\nproviders: \[\{"youtube":"ddddddddddd"\}\]/);
    assert.equal(mem.concept("personal/taste/music/eeeeeeeeeee.md")!.title, "eeeeeeeeeee");
    assert.equal(slug("  [MV] 『夜』 Foo/Bar "), "mv-夜-foo-bar");
    // Again: nothing new, and the backup does not double.
    const again = await importPlaylist(mem, lists, "PLx", new Set(["ggggggggggg", "hhhhhhhhhhh"]), refuse);
    assert.deepEqual([again.added.length, again.activated], [0, 0]);
    assert.equal(readText(join(dir, "backup/PLx.jsonl"), "utf8").trim().split("\n").length, 8);
    const first = await emptyPlaylist(mem, lists, "PLx", 1);
    assert.deepEqual([first.removed.map((r) => r.set), first.more, first.lostOthers], [["S0"], 3, []]);
    // The first read after a removal is a mix of before and after: it is not taken for lost lines.
    let reads = 0;
    const stale = { ...lists, read: async () => (++reads === 2 ? [row(2, "ddddddddddd", "x")] : [...rows]) };
    const rest = await emptyPlaylist(mem, stale, "PLx", 9, 0);
    assert.deepEqual([rest.stillThere, rest.lostOthers, rest.left], [0, [], 4]);
    assert.deepEqual(rows.map((r) => r.set), ["S1", "S5", "S6", "S7"]);
    await assert.rejects(createMix(mem, lists, "t", ["zzzzzzzzzzz"]), /not songs/);
    assert.deepEqual((await createMix(mem, lists, "t", ["personal/taste/music/seeded.md", "ddddddddddd"])).missing, []);
    assert.deepEqual(made, ["-aaaaaaaaaa", "ddddddddddd"]);
  }
  // mi. memory_import copies notes word for word: the body is the source's (only wikilinks change), nothing is written when
  // one target is taken or one file fails, and a credential in a note is refused like in any memory write.
  {
    const { OkfMemory } = await import("../../src/memory/okf.ts");
    const { memoryImportTool } = await import("../../src/threads/tools.ts");
    const mem = new OkfMemory(join(tmp, "mi-memory"));
    mem.write("taste/paper/old.md", { type: "paper", source: "KB memory/wiki/논문/old.md (u-1, 17)" }, "x");
    // A note that cites the file among other sources is not the file moved.
    mem.write("notes/cites.md", { type: "note", source: "asked in chat; KB memory/wiki/없는/글.md, web" }, "x");
    const files: Record<string, string> = {
      "memory/wiki/기술/a.md": '---\nid: id-a\ntitle: "A: 제목"\ntags:\n- tech\n- topic/plt\n---\n\n# A\n\n| 표 | [[기술/b]] |\n  들여쓰기 [[논문/old|옛 논문]] [[없는/글]]\n',
      "memory/wiki/기술/b.md": "---\ntitle: B\ntags: [x, y]\n---\n본문 --- 그대로\n",
      "memory/wiki/기술/key.md": `---\ntitle: K\n---\nghp_${"a".repeat(36)}\n`,
    };
    const tool = memoryImportTool(mem, { file: async (_repo, path) => files[path] ?? Promise.reject(new Error(`404 ${path}`)), paths: async (_repo, folder) => Object.keys(files).filter((p) => p.startsWith(folder)) });
    const run = (names: string[]) => tool.run({ repo: "me/kb", root: "memory/wiki", files: names.map((n) => ({ from: `memory/wiki/기술/${n}.md`, to: `wiki/pl/${n}.md` })) }) as Promise<string>;
    await assert.rejects(run(["a", "gone"]), /404/);
    assert.equal(mem.concept("wiki/pl/a.md"), undefined);
    assert.deepEqual(JSON.parse(await run(["a", "b"])).unresolved, ["없는/글"]);
    const a = mem.concept("wiki/pl/a.md")!;
    assert.deepEqual([a.title, a.tags, a.source], ["A: 제목", ["tech", "topic/plt"], "me/kb memory/wiki/기술/a.md (id-a)"]);
    assert.equal(a.body.trim(), "# A\n\n| 표 | wiki/pl/b.md |\n  들여쓰기 옛 논문(taste/paper/old.md) [[없는/글]]");
    assert.equal(mem.concept("wiki/pl/b.md")!.body.trim(), "본문 --- 그대로");
    await assert.rejects(run(["b"]), /taken/);
    files["memory/wiki/기술/c.md"] = "C\n";
    await assert.rejects(run(["c", "key"]), /credential/);
    // Shapes only the outbound credential gate knows (built here so the file itself carries none).
    for (const secret of [`-----BEGIN ${"RSA PRIVATE"} KEY-----`, `123456789:${"AA"}${"b".repeat(33)}`]) {
      files["memory/wiki/기술/key.md"] = `K\n\n${secret}\n`;
      await assert.rejects(run(["c", "key"]), /credential/);
    }
    assert.deepEqual(["c", "key"].map((n) => mem.concept(`wiki/pl/${n}.md`)), [undefined, undefined]);
    // A target only another tool may write is refused before the notes ahead of it are written.
    for (const to of ["blocks/x.md", "skills/x.md"]) {
      await assert.rejects(tool.run({ repo: "me/kb", root: "memory/wiki", files: [{ from: "memory/wiki/기술/c.md", to: "wiki/pl/c.md" }, { from: "memory/wiki/기술/b.md", to }] }) as Promise<string>, /is a (memory block|skill)/);
      assert.equal(mem.concept("wiki/pl/c.md"), undefined);
    }
    // A folder pair takes its notes along, says what it left, and a link an earlier import could not follow now can.
    Object.assign(files, { "memory/wiki/없는/글.md": "글\n", "memory/wiki/없는/안/속.md": "속 [[없는/글]]\n", "memory/wiki/없는/따로.md": "따로\n", "memory/wiki/없는/index.md": "목차\n", "memory/wiki/없는/그림.png": "x" });
    const folder = JSON.parse((await tool.run({ repo: "me/kb", root: "memory/wiki", files: [{ from: "memory/wiki/없는/", to: "wiki/new/" }, { from: "memory/wiki/없는/따로.md", to: "notes/따로.md" }] })) as string);
    assert.deepEqual(folder.imported.map((i: { path: string }) => i.path).sort(), ["notes/따로.md", "wiki/new/글.md", "wiki/new/안/속.md"]);
    assert.deepEqual([folder.skipped.sort(), folder.relinked, folder.unresolved], [["memory/wiki/없는/index.md", "memory/wiki/없는/그림.png"], ["wiki/pl/a.md"], []]);
    assert.match(mem.concept("wiki/pl/a.md")!.body, /옛 논문\(taste\/paper\/old\.md\) wiki\/new\/글\.md/);
    assert.deepEqual([mem.concept("wiki/pl/a.md")!.title, mem.concept("wiki/new/안/속.md")!.body.trim()], ["A: 제목", "속 wiki/new/글.md"]);
    // read() describes a symlink or a binary in words; file() must not hand those words over as the note.
    const { GithubReads } = await import("../../src/github/reads.ts");
    const reads = (body: unknown) => new GithubReads({ gh: async () => ({ code: 0, stdout: JSON.stringify(body), stderr: "" }) as never });
    const b64 = (s: string) => ({ type: "file", encoding: "base64", content: Buffer.from(s).toString("base64") });
    assert.equal(await reads(b64("가\n")).file("me/kb", "a.md"), "가\n");
    for (const body of [{ type: "symlink", target: "b.md" }, { type: "submodule" }, [], b64("a\0b")]) await assert.rejects(reads(body).file("me/kb", "a.md"), /is not a file|is binary/);
  }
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
    const { memoryRepoTool } = await import("../../src/threads/tools.ts");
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
    const { runGit } = await import("../../src/memory/repos.ts");
    const linked = join(mem.root, "projects/code");
    mkdirSync(linked, { recursive: true });
    const git = async (...a: string[]) => assert.equal((await runGit(["-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@t", ...a], linked)).code, 0, a.join(" "));
    const remote = join(tmp, "code.git");
    await git("init", "-q", "--bare", remote);
    await git("init", "-q", "-b", "main");
    await git("remote", "add", "origin", remote);
    writeFileSync(join(linked, "n.md"), "x");
    await git("add", "-A");
    await git("commit", "-q", "-m", "a");
    await assert.rejects(new MemoryRepos(mem.root).unlink("projects/code"), /1 commit\(s\) that are not on the remote/);
    assert.ok(existsSync(join(linked, ".git")));
    // Pushed once, then gone from the remote: the clone's own origin/main still says it is there.
    await git("push", "-q", "origin", "main");
    await git("--git-dir", remote, "update-ref", "-d", "refs/heads/main");
    await assert.rejects(new MemoryRepos(mem.root).unlink("projects/code"), /1 commit\(s\) that are not on the remote/);
    await git("push", "-q", "origin", "main");
    await git("remote", "set-url", "origin", `${remote}-gone`);
    await assert.rejects(new MemoryRepos(mem.root).unlink("projects/code"), /git fetch/);
    assert.ok(existsSync(join(linked, ".git")));
    await git("remote", "set-url", "origin", remote);
    await new MemoryRepos(mem.root).unlink("projects/code");
    assert.deepEqual(listDir(linked), ["n.md"]);
    // The first line of git status keeps its empty index column: " M" (unstaged) must not read as "M" (staged).
    const unstaged = new MemoryRepos(mem.root, { git: async (a) => ({ code: 0, stdout: a[0] === "status" ? " M a.md\n M b.md\n" : "0\n", stderr: "" }) });
    assert.equal(await unstaged.status("personal/taste"), " M a.md\n M b.md\nunpushed commits: 0");
  }

  // gi. Issues drafted in a note: only the user's yes files them, #KEY becomes the number (also of an issue filed later),
  // a # line in a code block is no heading, and a failure half way names what is and is not on GitHub.
  {
    const { GithubIssues } = await import("../../src/github/issues.ts");
    const { githubIssuesTool } = await import("../../src/threads/tools.ts");
    const note = "---\ntype: note\n---\nintro\n\n# A. first\n\nsee #B and #59\n```sh\n# B. not a heading\n#[test]\n```\n\n# B. second\n\nplain\n";
    const run = async (choice: boolean, failAt = Infinity) => {
      const calls: string[][] = [];
      let n = 7;
      const issues = new GithubIssues({ gh: async (a) => {
        calls.push(a);
        return calls.length >= failAt ? { code: 1, stdout: "", stderr: "boom" } : { code: 0, stdout: `https://github.com/o/r/issues/${++n}\n`, stderr: "" };
      } });
      const asked: string[] = [];
      githubIssuesTool({ requestDecision: (q: string) => (asked.push(q), { id: "q1" }) } as never, issues, { read: () => note }, "t1").run({ repo: "o/r", note: "n.md" });
      assert.match(asked[0]!, /o\/r[^]*A\. first\nB\. second$/);
      assert.equal(calls.length, 0);
      const filed: unknown[] = [];
      assert.equal(issues.resolve("other", true, () => undefined), undefined);
      await issues.resolve("q1", choice, (threadId, f) => filed.push(threadId, f));
      assert.equal(issues.resolve("q1", true, () => undefined), undefined);
      return { calls, filed };
    };
    assert.deepEqual(await run(false), { calls: [], filed: [] });
    const yes = await run(true);
    assert.deepEqual(yes.calls.map((c) => c.slice(0, 3)), [["issue", "create", "--repo"], ["issue", "create", "--repo"], ["issue", "edit", "8"]]);
    assert.equal(yes.calls[2]!.at(-1), "see #9 and #59\n```sh\n# B. not a heading\n#[test]\n```");
    assert.equal((yes.filed[1] as { ok: boolean }).ok, true);
    const half = (await run(true, 2)).filed[1] as { ok: boolean; created: { key: string }[]; notCreated: string[] };
    assert.deepEqual([half.ok, half.created.map((c) => c.key), half.notCreated], [false, ["A"], ["B"]]);
    // A heading with a number rewrites that issue and never makes a new one.
    const { parseIssues } = await import("../../src/github/issues.ts");
    const calls: string[][] = [];
    const issues = new GithubIssues({ gh: async (a) => (calls.push(a), { code: 0, stdout: "https://github.com/o/r/issues/68\n", stderr: "" }) });
    issues.stage("q2", { threadId: "t1", repo: "o/r", issues: parseIssues("# #68. new title\n\nsee #70\n") });
    let filed: { ok: boolean; created: { rewritten?: true }[] } | undefined;
    await issues.resolve("q2", true, (_threadId, f) => { filed = f; });
    assert.deepEqual(calls, [["issue", "edit", "68", "--repo", "o/r", "--title", "new title", "--body", "see #70"]]);
    assert.deepEqual([filed?.ok, filed?.created[0]?.rewritten], [true, true]);
  }
  passed = true;
} finally {
  await finish(passed);
}
