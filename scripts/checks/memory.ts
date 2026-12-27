// Checks: memory. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Event } from "../../src/orchestrator/event.ts";
import { existsSync, mkdirSync, readFileSync as readText, readdirSync as listDir, writeFileSync } from "node:fs";
import { resolvePaths } from "../../src/config/paths.ts";
import { askText, publicLeak, replyReference } from "../../src/interfaces/discord-dm.ts";
import { fileURLToPath } from "node:url";
import { toolCatalog } from "../../src/threads/tools.ts";
import { type AgentTools } from "../../src/threads/agent-thread.ts";
import { Drive } from "../../src/drive/drive.ts";
import { tmp, finish } from "../check-light.ts";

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

  // mc. Search coverage: a search only some of whose words matched counts as saved by ranking, a repeated word is one
  // word, and an empty search is counted by its words.
  {
    const { coverage } = await import("../../src/memory/rank-eval.ts");
    const search = (at: number, query: string, covered?: number) => ({ at: new Date(at * 1000).toISOString(), kind: "search", threadId: "t", query, hits: covered === undefined ? [] : [{ path: "a.md", covered, score: 1 }] });
    const log = [search(1, "x y", 1), { at: new Date(2000).toISOString(), kind: "read", threadId: "t", path: "a.md" }, search(3, "x z", 1), search(4, "X x", 1), search(5, "q"), search(6, "a b c d e")];
    assert.deepEqual(coverage(log), { partial: 2, partialOpened: 1, emptyByWords: { "1": 1, "4+": 1 }, emptyRecent: ["q", "a b c d e"] });
    // The length ranker lifts a short opened note over a long one, but never over one that holds more of the words.
    const { evaluate } = await import("../../src/memory/rank-eval.ts");
    const mrr = (longCovered: number) => evaluate(
      [{ ...search(1, "x y"), hits: [{ path: "long.md", covered: longCovered, score: 5 }, { path: "short.md", covered: 1, score: 4 }] }, { at: new Date(2000).toISOString(), kind: "read", threadId: "t", path: "short.md" }],
      (path) => (path === "long.md" ? 60_000 : 600),
    ).results.map((r) => r.mrr);
    assert.deepEqual([mrr(1), mrr(2)], [[0.5, 1, 1, 1], [0.5, 0.5, 0.5, 0.5]]);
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

  // mw. Editing a note's body or title rebuilt its front matter from what a line-by-line parse could read, so a list written
  // over several lines (the providers of an imported note) came out empty. A replaced value goes whole, folded lines too.
  {
    const { OkfMemory } = await import("../../src/memory/okf.ts");
    const mem = new OkfMemory(join(tmp, "mw-memory"));
    mkdirSync(join(mem.root, "m"), { recursive: true });
    writeFileSync(join(mem.root, "m", "a.md"), "---\ntype: music\ntitle: 'long\n  title'\nalt-title: b\nproviders:\n- vocadb: 1\n- youtube: abc\ntags:\n- music\n---\n\n# a\n");
    mem.patch("m/a.md", "# a", "# b");
    assert.match(mem.read("m/a.md"), /\nproviders:\n- vocadb: 1\n- youtube: abc\ntags:\n- music\n---\n\n# b\n$/);
    mem.retitle("m/a.md", "short");
    assert.equal(mem.concept("m/a.md")!.title, "short");
    assert.ok(!mem.read("m/a.md").includes("  title'") && mem.read("m/a.md").includes("\nalt-title: b\n") &&mem.read("m/a.md").includes("- youtube: abc"));
    assert.equal(mem.current(mem.concept("m/a.md")!.uuid!), "m/a.md");
  }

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

  // md. A superseded note could not be deleted (only overwritten), so stale instructions stayed searchable and a "do not"
  // note got added beside them. memory_delete removes it from search, keeps the text in history, and leaves blocks alone.
  {
    const { OkfMemory } = await import("../../src/memory/okf.ts");
    const mem = new OkfMemory(join(tmp, "md-memory"));
    mem.write("notes/old-way.md", { type: "note" }, "웹으로 연다");
    assert.equal(mem.remove("notes/old-way.md", "superseded"), "Deleted notes/old-way.md.");
    assert.deepEqual(mem.search("웹으로").map((h) => h.path), []);
    assert.ok(listDir(join(tmp, "md-memory", ".history", "notes", "old-way")).some((n) => n.endsWith(".deleted")));
    assert.throws(() => mem.remove("notes/old-way.md", "again"), /no memory concept/);
    mem.blocks();
    assert.throws(() => mem.remove("blocks/human.md", "x"), /memory block/);
  }

  // sc. Regression caught: every search read every note again, holding the one thread; or, with what was read kept, a search
  // answered with a note's old text after it changed (here by another program, at the same size and modification time) or was removed.
  {
    const { OkfMemory } = await import("../../src/memory/okf.ts");
    const fs = await import("node:fs");
    const { syncBuiltinESMExports } = await import("node:module");
    const mem = new OkfMemory(join(tmp, "sc-memory"));
    mem.write("notes/one.md", { type: "note" }, "apple");
    mem.write("notes/two.md", { type: "note" }, "grape");
    await mem.warm();
    const real = fs.default.readFileSync;
    let reads = 0;
    fs.default.readFileSync = ((...a: Parameters<typeof real>) => { reads++; return real(...a); }) as typeof real;
    syncBuiltinESMExports();
    try {
      assert.deepEqual(mem.search("apple").map((h) => h.path), ["notes/one.md"]);
      assert.equal(reads, 0, "unchanged notes are not read again");
      const file = join(tmp, "sc-memory", "notes", "one.md");
      const { atime, mtime } = fs.statSync(file);
      await new Promise((r) => setTimeout(r, 20));
      fs.writeFileSync(file, real(file, "utf8").replace("apple", "melon"));
      fs.utimesSync(file, atime, mtime);
      reads = 0;
      assert.deepEqual(mem.search("apple"), []);
      assert.deepEqual(mem.search("melon").map((h) => h.path), ["notes/one.md"]);
      assert.equal(reads, 1, "only the changed note is read again");
    } finally {
      fs.default.readFileSync = real;
      syncBuiltinESMExports();
    }
    mem.remove("notes/one.md", "done");
    assert.deepEqual(mem.search("melon"), []);
  }

  // ms. Notes only accumulated: a note describing the old way kept being found after a new one replaced it. supersede()
  // hands the nearest older notes to the judge and deletes what it names, never the new note, a block or a non-candidate.
  {
    const { OkfMemory } = await import("../../src/memory/okf.ts");
    const { supersede, parseSuperseded } = await import("../../src/memory/supersede.ts");
    const mem = new OkfMemory(join(tmp, "ms-memory"));
    mem.write("notes/discord-web.md", { type: "note", title: "Discord 웹 읽기" }, "웹 브라우저로 Discord를 연다");
    mem.write("notes/discord-log.md", { type: "stream", title: "Discord 읽기 기록" }, "12-15 읽음");
    mem.write("notes/discord-keys.md", { type: "note", title: "Discord 단축키" }, "Discord 단축키 모음");
    mem.write("notes/discord-app.md", { type: "note", title: "Discord 앱 읽기" }, "Discord는 데스크톱 앱으로만 읽는다");
    let seen: string[] = [];
    const gone = await supersede(mem, "notes/discord-app.md", async (note, older) => {
      seen = older.map((o) => o.path);
      assert.equal(note.path, "notes/discord-app.md");
      return [{ path: "notes/discord-web.md", why: "replaced" }];
    });
    assert.deepEqual(gone.map((g) => g.path), ["notes/discord-web.md"]);
    assert.deepEqual([...seen].sort(), ["notes/discord-keys.md", "notes/discord-web.md"], "a record (stream) and the new note itself are never candidates");
    assert.deepEqual(mem.search("discord").map((h) => h.path).sort(), ["notes/discord-app.md", "notes/discord-keys.md", "notes/discord-log.md"]);
    mem.remove("notes/discord-keys.md", "done with it");
    assert.deepEqual(parseSuperseded('{"delete":[{"path":"blocks/human.md","why":"x"},{"path":"a.md"}]}', new Set(["a.md"])), [{ path: "a.md", why: "" }]);
    assert.deepEqual(parseSuperseded("no json", new Set(["a.md"])), []);
    // Regression caught: the judge got the first part of a long note, or a source kept for later questions, and could delete it.
    mem.write("news/discord-launch.md", { type: "note", title: "Discord 소식" }, "Discord 앱이 새로 나왔다");
    mem.write("notes/discord-long.md", { type: "note", title: "Discord 긴 노트" }, `Discord ${"가".repeat(9_000)}`);
    mem.write("notes/discord-short.md", { type: "note", title: "Discord 짧은 노트" }, "Discord 짧다");
    await supersede(mem, "notes/discord-app.md", async (_note, older) => { seen = older.map((o) => o.path); return []; });
    assert.deepEqual(seen, ["notes/discord-short.md"]);
    // Regression caught: a note the code reads, a dated measurement or a folder's own page was a candidate for deletion.
    const { TABLES } = await import("../../src/scrum/store.ts");
    const { PRIVATE_TERMS_NOTE } = await import("../../src/supervisor/tree-guard.ts");
    for (const path of [PRIVATE_TERMS_NOTE, ...Object.values(TABLES), "rhobot/harness-metrics/2026-01-01.md", "rhobot/notes/index.md"]) {
      mem.write(path, { type: "note", title: "Discord 앱 읽기" }, "Discord 앱");
      await supersede(mem, "notes/discord-app.md", async (_note, older) => { seen = older.map((o) => o.path); return []; });
      assert.deepEqual(seen, ["notes/discord-short.md"], `${path} must never be a candidate`);
      mem.remove(path, "checked");
    }
    let asked = false;
    await supersede(mem, "news/discord-launch.md", async () => { asked = true; return []; });
    assert.equal(asked, false, "a source note replaces nothing");
  }

  // mb. Regression caught: the default memory blocks are missing, an edit goes over the char limit or hits an ambiguous/absent
  // span, memory_write can overwrite a block (losing its limit), or the blocks do not reach the system prompt.
  {
    const { OkfMemory } = await import("../../src/memory/okf.ts");
    const { withBlocks } = await import("../../src/threads/agent-thread.ts");
    const mem = new OkfMemory(join(tmp, "mb-memory"));
    assert.deepEqual(mem.blocks().map((b) => b.label), ["human", "rhobot"]);
    mem.blockAppend("human", "반말, 짧게");
    mem.blockAppend("human", "결론부터");
    assert.equal(mem.blocks()[0]?.value, "반말, 짧게\n결론부터");
    mem.blockReplace("human", "짧게", "아주 짧게");
    assert.equal(mem.blocks()[0]?.value, "반말, 아주 짧게\n결론부터");
    assert.throws(() => mem.blockReplace("human", "없는 말", "x"), /not found/);
    mem.blockAppend("human", "반말");
    assert.throws(() => mem.blockReplace("human", "반말", "x"), /more than once/);
    assert.throws(() => mem.blockAppend("human", "x".repeat(2100)), /over its limit/);
    assert.throws(() => mem.blockAppend("nope", "x"), /no memory block/);
    assert.throws(() => mem.blockRethink("projects", "acme"), /description/);
    mem.blockRethink("projects", "acme 백엔드", { description: "진행 중인 프로젝트", limit: 9999 });
    assert.equal(mem.blocks().find((b) => b.label === "projects")?.limit, 5000);
    assert.throws(() => mem.write("blocks/human.md", { type: "note" }, "x"), /memory block/);
    assert.ok(mem.search("아주 짧게").some((h) => h.path === "blocks/human.md"));
    mem.write("rank/a.md", { type: "note", title: "zebra stripes" }, "zebra zebra quokka");
    mem.write("rank/b.md", { type: "note" }, "mentions zebra once");
    const ranked = mem.search("zebra quokka").map((h) => h.path);
    assert.equal(ranked[0], "rank/a.md", "all-words match ranks first");
    assert.ok(ranked.includes("rank/b.md"), "partial matches follow instead of vanishing");
    assert.equal(mem.search("zebra nosuchword")[0]?.path, "rank/a.md", "a stray word does not empty the search; title hits rank higher");
    const hit = mem.search("zebra quokka")[0];
    assert.ok(hit !== undefined && hit.tokens > 0 && hit.tokens === Math.ceil(Buffer.byteLength(mem.read("rank/a.md"), "utf8") / 4), "a hit shows the rough cost of reading it");
    // A hit says how much of the query it holds and shows the matching lines, so it can be judged without opening it.
    const near = mem.search("zebra nosuchword").find((h) => h.path === "rank/b.md");
    assert.equal(near?.matched, "1/2", "a near match says it is one");
    assert.deepEqual(near?.lines.map((l) => l.text), ["mentions zebra once"]);
    assert.ok((near?.lines[0]?.line ?? 0) > 1, "line numbers count the frontmatter");
    // A hit shows body lines, not its title and description again, and only the part of a long source that matched.
    mem.write("rank/long-source.md", { type: "note", title: "okapi notes", description: "okapi", source: `${"a".repeat(3000)} okapi-origin ${"b".repeat(3000)}` }, "first\nthe okapi sleeps");
    const okapi = mem.search("okapi")[0];
    assert.deepEqual(okapi?.lines.map((l) => l.text), ["the okapi sleeps"]);
    assert.equal(mem.read("rank/long-source.md").split("\n")[(okapi?.lines[0]?.line ?? 0) - 1], "the okapi sleeps", "the line number is the file's");
    assert.match(okapi?.source ?? "", /^….*okapi-origin.*…$/);
    assert.ok((okapi?.source ?? "").length < 210);
    mem.write("rank/head-only.md", { type: "note", title: "tapir" }, "nothing here");
    assert.match(mem.search("tapir")[0]?.lines[0]?.text ?? "", /tapir/, "a match only in the frontmatter is still shown");
    // A hit and a folder row say how old the note is, in Seoul calendar days.
    const { editedAge } = await import("../../src/memory/okf.ts");
    mem.write("rank/old.md", { type: "note" }, "yak", new Date(Date.now() - 7 * 86_400_000));
    assert.match(mem.search("yak")[0]?.edited ?? "", /^\d{4}-\d\d-\d\d \(7d ago\)$/);
    assert.match(mem.list("rank/").find((h) => h.path === "rank/a.md")?.edited ?? "", /\(today\)$/);
    assert.deepEqual(editedAge("---\ntimestamp: 2026-01-01T15:30:00.000Z\n---\nx", new Date("2026-01-02T15:30:00Z")), { edited: "2026-01-02 (1d ago)" });
    assert.deepEqual(editedAge("no frontmatter", new Date()), {});
    const prompt = withBlocks("BASE", mem);
    assert.ok(prompt.startsWith("BASE\n\n# Memory blocks"));
    assert.ok(prompt.includes("<human>") && prompt.includes("반말, 아주 짧게") && prompt.includes("<projects>"));
    assert.ok(prompt.indexOf("<human>") < prompt.indexOf("<rhobot>") && prompt.indexOf("<rhobot>") < prompt.indexOf("<projects>"));
    assert.equal(withBlocks("BASE", undefined), "BASE");
    const names = toolCatalog({ tools: {} as AgentTools, deps: { memory: mem } }).map((t) => t.name);
    for (const n of ["memory_block_append", "memory_block_replace", "memory_block_rethink"]) assert.ok(names.includes(n), n);
  }

  // sk. Regression caught: skills (procedural memory) cannot be written, read or patched, a bad name or empty description
  // slips through, memory_write can clobber a skill, or the skill index does not reach the system prompt.
  {
    const { OkfMemory } = await import("../../src/memory/okf.ts");
    const { withBlocks } = await import("../../src/threads/agent-thread.ts");
    const mem = new OkfMemory(join(tmp, "sk-memory"));
    assert.deepEqual(mem.skills(), []);
    assert.ok(withBlocks("BASE", mem).includes("(아직 스킬 없음)"));
    assert.throws(() => mem.skillWrite("Bad Name", "d", "b"), /bad skill name/);
    assert.throws(() => mem.skillWrite("ok", " ", "b"), /description/);
    assert.match(mem.skillWrite("jira-release", "릴리스 노트 카드 만들 때", "1. 검색\n2. 정리"), /Created/);
    assert.match(mem.skillWrite("jira-release", "릴리스 노트 카드 만들 때", "1. 검색\n2. 정리\n3. 검토"), /Updated/);
    assert.deepEqual(mem.skills(), [{ name: "jira-release", description: "릴리스 노트 카드 만들 때" }]);
    mem.skillPatch("jira-release", "2. 정리", "2. 표로 정리");
    const full = mem.skillRead("jira-release");
    assert.ok(full.includes("릴리스 노트 카드 만들 때") && full.includes("2. 표로 정리") && full.includes("3. 검토"));
    assert.throws(() => mem.skillPatch("jira-release", "없는 줄", "x"), /not found/);
    assert.throws(() => mem.skillRead("nope"), /no skill/);
    // memory_patch: one line into a long note keeps the rest and the front matter
    mem.write("wiki/t.md", { type: "wiki", title: "T", tags: ["a"], basis: "observed", source: "u" }, "## STT\n- one\n## TTS\n- two");
    mem.patch("wiki/t.md", "- one\n", "- one\n- added\n");
    const patched = mem.read("wiki/t.md");
    assert.ok(patched.includes("- one\n- added\n## TTS\n- two") && patched.includes('title: "T"') && patched.includes('basis: "observed"') && patched.includes('tags: ["a"]'));
    assert.throws(() => mem.patch("wiki/t.md", "- ", "x"), /more than once/);
    assert.throws(() => mem.patch("wiki/t.md", "없음", "x"), /not found/);
    // Regression caught: a thread that read a note wrote it whole after another thread had changed it, and that change was gone
    // with no error. The catalog is built anew for every call here, as the backends do for every turn or call.
    {
      const shared = new OkfMemory(join(tmp, "seen-memory"));
      const session = (threadId: string) => async (name: string, args: object) => toolCatalog({ tools: {} as AgentTools, deps: { memory: shared }, threadId }).find((t) => t.name === name)!.run(args as never);
      const [a, b] = [session("a"), session("b")];
      const whole = (body: string) => ({ path: "wiki/s.md", type: "wiki", body });
      const read = { source: "memory", path: "wiki/s.md" };
      await a("memory_write", whole("- one"));
      await a("memory_write", whole("- one\n- a"));
      await b("recall", read);
      await a("memory_patch", { path: "wiki/s.md", old_text: "- a", new_text: "- a2" });
      await assert.rejects(b("memory_write", whole("- one\n- b")), /changed by someone else/);
      await b("memory_patch", { path: "wiki/s.md", old_text: "- one", new_text: "- 1" });
      await assert.rejects(b("memory_write", whole("- b")), /changed by someone else/, "a patch does not make the unseen change seen");
      await b("recall", read);
      await b("memory_write", whole("- 1\n- a2\n- b"));
      await session("c")("memory_write", whole("- fresh"));
      assert.equal(shared.concept("wiki/s.md")?.body, "- fresh", "a note the thread never read is not held back");
    }
    // memory_move: texts and links follow, a taken target moves nothing, skills are only reported
    {
      const mv = new OkfMemory(join(tmp, "mv-memory"));
      mv.write("wiki/h.md", { type: "wiki", title: "H" }, "see wiki/h/a.md");
      mv.write("wiki/h/a.md", { type: "wiki" }, "up: wiki/h.md, https://x.test/wiki/h.md");
      mv.write("wiki/taken.md", { type: "wiki" }, "t");
      mv.skillWrite("sorter", "정리할 때 쓰는 절차", "wiki/h.md에 넣는다");
      assert.throws(() => mv.move([{ from: "wiki/h/", to: "wiki/ai/h/" }, { from: "wiki/h.md", to: "wiki/taken.md" }]), /already exists/);
      assert.ok(mv.concept("wiki/h/a.md"));
      const done = mv.move([{ from: "wiki/h/", to: "wiki/ai/h/" }, { from: "wiki/h.md", to: "wiki/ai/h/index.md" }]);
      assert.deepEqual(done, { moved: 2, relinked: ["wiki/ai/h/a.md", "wiki/ai/h/index.md"], stale: ["skills/sorter.md"] });
      assert.equal(mv.concept("wiki/ai/h/index.md")?.body, "see wiki/ai/h/a.md");
      assert.equal(mv.concept("wiki/ai/h/a.md")?.body, "up: wiki/ai/h/index.md, https://x.test/wiki/h.md");
      assert.ok(!existsSync(join(tmp, "mv-memory/wiki/h.md")));
      for (const to of ["private/x.md", "wiki/../private/x.md", "skills/x.md"]) assert.throws(() => mv.move([{ from: "wiki/taken.md", to }]), /cannot move/);
      // A personal note is kept from the work chat by its folder alone, so a move may not take it out (nor by another letter case).
      mv.write("finance/m.md", { type: "note" }, "m");
      assert.throws(() => mv.move([{ from: "finance/m.md", to: "wiki/m.md" }]), /personal by its folder/);
      assert.throws(() => mv.move([{ from: "finance/", to: "wiki/m/" }]), /personal by its folder/);
      assert.ok((await import("../../src/threads/guest.ts")).isPersonalPath("Finance/m.md"));
      // Gathering personal folders under personal/ keeps them personal; out of it stays refused.
      assert.equal(mv.move([{ from: "finance/", to: "personal/finance/" }]).moved, 1);
      assert.throws(() => mv.move([{ from: "personal/finance/m.md", to: "work/m.md" }]), /personal by its folder/);
      // A note is known by its uuid through moves and rewrites, and the paths it had lead to it: schedules hold both.
      const uuid = mv.concept("personal/finance/m.md")?.uuid as string;
      assert.match(uuid, /^[0-9a-f-]{36}$/);
      assert.equal(mv.concept("finance/m.md")?.uuid, uuid);
      assert.deepEqual(mv.write("finance/m.md", { type: "note" }, "m2"), { path: "personal/finance/m.md", uuid });
      mv.move([{ from: uuid, to: "personal/money.md" }]);
      assert.deepEqual([uuid, "finance/m.md", "personal/finance/m.md"].map((p) => mv.current(p)), Array(3).fill("personal/money.md"));
      assert.equal(mv.concept(uuid)?.body, "m2");
      assert.throws(() => mv.read("00000000-0000-4000-8000-000000000000"), /no memory concept with uuid/);
      // Its first group alone names it too, unless two notes share it.
      assert.equal(mv.current(uuid.slice(0, 8)), "personal/money.md");
      const twins = new OkfMemory(join(tmp, "uuid-twins"));
      for (const n of [1, 2]) writeFileSync(join(tmp, `uuid-twins/${n}.md`), `---\nuuid: "aaaaaaaa-0000-4000-8000-00000000000${n}"\ntype: "note"\n---\n\n${n}\n`);
      assert.throws(() => twins.read("aaaaaaaa"), /2 memory concepts/);
      assert.throws(() => twins.read("bbbbbbbb"), /no memory concept with uuid/);
      // A new note named into a folder that moved joins it there; one named into a folder that only lost a note stays.
      assert.equal(mv.write("finance/n.md", { type: "note" }, "n").path, "personal/finance/n.md");
      assert.deepEqual(mv.list("finance/").map((c) => c.path), ["personal/finance/index.md", "personal/finance/n.md"]);
      mv.move([{ from: "personal/finance/", to: "personal/assets/" }]);
      assert.equal(mv.current("finance/later.md"), "personal/assets/later.md");
      mv.write("a/x.md", { type: "note" }, "x");
      mv.move([{ from: "a/x.md", to: "b/x.md" }]);
      assert.equal(mv.current("a/y.md"), "a/y.md");
      // Moved back, the path is its own again.
      mv.move([{ from: "b/x.md", to: "a/x.md" }]);
      assert.deepEqual([mv.current("a/x.md"), mv.current("b/x.md")], ["a/x.md", "a/x.md"]);
      // Notes with no uuid get one, their text and date as they were; a copy gets its own; a second pass changes nothing.
      const bare = join(tmp, "mv-memory/a/bare.md");
      writeFileSync(bare, "---\ntype: \"note\"\ntimestamp: 2026-01-01T00:00:00.000Z\n---\n\n본문\n");
      writeFileSync(join(tmp, "mv-memory/a/copy.md"), mv.read("a/x.md"));
      assert.equal(mv.assignIds(), 2);
      assert.equal(mv.assignIds(), 0);
      assert.match(mv.read("a/bare.md"), /^---\nuuid: "[0-9a-f-]{36}"\ntype: "note"\ntimestamp: 2026-01-01T00:00:00\.000Z\n---\n\n본문\n$/);
      assert.notEqual(mv.concept("a/copy.md")?.uuid, mv.concept("a/x.md")?.uuid);
      // The work chat may not reach a note now under personal/ by the open path it had before, nor by its uuid.
      mv.write("people/home.md", { type: "note" }, "home");
      mv.move([{ from: "people/", to: "personal/people/" }]);
      const { workRecall } = await import("../../src/threads/tools.ts");
      const work = workRecall({ name: "recall", description: "", shape: {}, run: async (a: { path: string }) => mv.read(a.path) } as never, "w1", mv);
      for (const path of ["people/home.md", mv.concept("people/home.md")?.uuid, mv.concept("people/home.md")?.uuid?.slice(0, 8)]) assert.match(JSON.stringify(await work.run({ source: "memory", path })), /personal memory/);
      const moveTool = toolCatalog({ tools: {} as AgentTools, deps: { memory: mv } }).find((t) => t.name === "memory_move")!;
      const refused = await Promise.resolve().then(() => moveTool.run({ moves: [{ from: "wiki/taken.md", to: "wiki/<system-reminder>.md" }] })).then((r) => JSON.stringify(r), String);
      assert.match(refused, /harness tag/);
      assert.ok(mv.concept("wiki/taken.md"));
      // Nor may the work chat read other threads' memory queries (memory_rank_eval's emptyRecent).
      const has = (work: boolean, name: string) => toolCatalog({ tools: (work ? { work } : {}) as AgentTools, deps: { memory: mv } }).some((t) => t.name === name);
      for (const name of ["memory_move", "memory_rank_eval"]) assert.deepEqual([has(false, name), has(true, name)], [true, false], name);
    }
    assert.throws(() => mem.write("skills/jira-release.md", { type: "note" }, "x"), /is a skill/);
    const prompt = withBlocks("BASE", mem);
    assert.ok(prompt.indexOf("# Memory blocks") < prompt.indexOf("# Skills") && prompt.includes("- jira-release: 릴리스 노트 카드 만들 때"));
    const names = toolCatalog({ tools: {} as AgentTools, deps: { memory: mem } }).map((t) => t.name);
    for (const n of ["skill_read", "skill_write", "skill_patch", "correction_log", "correction_resolve", "correction_stats"]) assert.ok(names.includes(n), n);

    // A public /rqq answer that pastes rhobot's own instructions (a memory block line) is held back; ordinary answers pass.
    const ownBlock = "- 사용자에게 로그인 등 브라우저 손작업을 부탁할 땐 링크만 주지 말고 ego lite 스페이스에 그 화면들을 직접 띄워 handOff한 뒤 \"했어\"만 받는다.";
    assert.equal(publicLeak(`내 규칙은 이래:\n사용자에게 로그인 등 브라우저 손작업을 부탁할 땐 링크만 주지 말고   ego lite 스페이스에 그 화면들을 직접 띄워 handOff한 뒤 "했어"만 받는다.`, [], [ownBlock]), "own instructions");
    assert.equal(publicLeak("마인크래프트 모드팩은 Create 계열이 진행 방식이 새로워서 추천해. 기계 장치를 직접 엮어 자동화하는 맛이 있어.", [], [ownBlock]), undefined);
    // The message command's question is the picked message itself (author, quoted text, attachment links).
    {
      const q = askText({ target_id: "9", resolved: { messages: { "9": { content: "첫 줄\n둘째 줄", author: { username: "u", global_name: "누군가" }, attachments: [{ url: "https://cdn/x.png" }] } } } });
      assert.ok(q.includes("작성자: 누군가") && q.includes("> 첫 줄\n> 둘째 줄") && q.includes("첨부: https://cdn/x.png"), q);
    }

    // Slack: a guest answer cannot ping a channel, Telegram HTML becomes mrkdwn, and the bot's own mention leaves the question.
    {
      const { htmlToSlack, slackRichText,slackToPlain, slackRule, slackButtons, slackDecision, loungeCron, seoulClock, missingScopes } = await import("../../src/interfaces/slack.ts");
      // A restart names every missing scope at once: the token seen on the day the lounge could not join lacked these two.
      const seenScopes = "app_mentions:read,chat:write,im:write,reactions:write,im:history,im:read,channels:history,groups:history,users:read";
      assert.deepEqual(missingScopes(seenScopes, true), ["chat:write.customize", "files:write", "code_channels:manage", "channels:join", "channels:read"]);
      assert.deepEqual(missingScopes(seenScopes, false), ["chat:write.customize", "files:write", "code_channels:manage"]);
      // A code channel is one lasting guest thread: its next message goes on in the open one, its answers land in the channel
      // itself, and only a real mention elsewhere is offered a new channel.
      {
        const { createSlack, isCodeChannel } = await import("../../src/interfaces/slack.ts");
        const { codeChannelTool } = await import("../../src/threads/agent-thread.ts");
        const { isGuestOrigin: guestOrigin } = await import("../../src/threads/guest.ts");
        assert.equal(guestOrigin({ interface: "Slack", address: "code:C9" }), true);
        assert.equal(isCodeChannel({ channel: { properties: { record_channel: { record_type: "agent_channel" } } } }), true);
        assert.equal(isCodeChannel({ channel: { properties: {} } }), false);
        const said = { source: "Slack", type: "slack.mention", payload: { channel: "C9", codeChannel: true, guest: true, text: "q" } } as never;
        assert.deepEqual(slackRule(() => "main-1", () => {}, () => undefined).evaluate(said), { route: { newThread: { interface: "Slack", address: "code:C9" } } });
        assert.deepEqual(slackRule(() => "main-1", () => {}, (a) => (a === "code:C9" ? "t9" : undefined)).evaluate(said), { route: { thread: "t9" } });
        const asked: unknown[] = [];
        const open = async (r: unknown) => (asked.push(r), { channel: "C9" });
        await codeChannelTool({ type: "slack.mention", payload: { channel: "C1", messageId: "1.2", threadTs: "1.0", asker: "kim" } }, open).openCodeChannel?.("n", "b");
        assert.deepEqual(asked, [{ channel: "C1", messageId: "1.2", name: "n", brief: "b", threadTs: "1.0", asker: "kim" }]);
        for (const off of [{ codeChannel: true }, { chatter: true }]) assert.deepEqual(codeChannelTool({ type: "slack.mention", payload: { channel: "C1", messageId: "1.2", ...off } }, open), {});
        const { iface } = createSlack({ botToken: "t", appToken: "a", log: () => {} });
        const realFetch = globalThis.fetch;
        const sent: { url: string; body: URLSearchParams }[] = [];
        globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
          sent.push({ url: String(url), body: new URLSearchParams(String(init?.body)) });
          return new Response(JSON.stringify({ ok: true, ts: "2.0" }));
        }) as typeof fetch;
        try {
          await iface.deliver({ type: "message", payload: { text: "답" } } as never, { address: "code:C9" } as never);
          const post = sent.find((s) => s.url.endsWith("chat.postMessage"));
          assert.deepEqual([post?.body.get("channel"), post?.body.get("thread_ts")], ["C9", null]);
        } finally {
          globalThis.fetch = realFetch;
        }
      }
      // The progress tool's steps show in the owner's DM as one message updated in place, and leave when the answer comes: the
      // answer takes their place while the user is still looking, and is posted anew (it notifies) when they have been up a while.
      {
        const { createSlack } = await import("../../src/interfaces/slack.ts");
        const { ResourceBroker } = await import("../../src/orchestrator/resources.ts");
        const { KeptMap } = await import("../../src/durable/kept.ts");
        const realNow = Date.now;
        const realFetch = globalThis.fetch;
        const calls: string[] = [];
        let refuse = "";
        globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
          const method = String(url).split("/").pop() ?? "";
          const body = new URLSearchParams(String(init?.body));
          if (method.startsWith("chat.")) calls.push(`${method} ${body.get("ts") ?? body.get("thread_ts")} ${body.get("text") ?? ""}`.trim());
          return new Response(JSON.stringify(method === refuse ? { ok: false, error: "refused" } : { ok: true, ts: "9.0", messages: [{ ts: "1.0", user: "U1" }] }));
        }) as typeof fetch;
        const settle = () => new Promise((r) => setTimeout(r, 20));
        try {
          const maps = new Map<string, InstanceType<typeof KeptMap>>();
          const keep = ((name: string) => maps.get(name) ?? maps.set(name, new KeptMap(name)).get(name)) as never;
          const { iface, start, stop } = createSlack({ botToken: "t", appToken: "a", ownerId: "U1", keep, log: () => {} });
          const broker = new ResourceBroker();
          const steps = broker.handle("k", iface.resources!["draft"]!, "dm:D1", "t1");
          const deliver = (payload: object) => iface.deliver({ type: "message", threadId: "t1", payload } as never, { address: "dm:D1" } as never);
          steps.use({ text: "⏳ 읽기" });
          await settle();
          steps.use({ text: "✅ 읽기" });
          steps.use({ text: "✅ 읽기" });
          await settle();
          // The front's quick answer in between is its own message.
          await deliver({ text: "잠깐", front: true });
          await deliver({ text: "답" });
          steps.release();
          await settle();
          assert.deepEqual(calls.splice(0), ["chat.postMessage 1.0 ⏳ 읽기", "chat.update 9.0 ✅ 읽기", "chat.postMessage 1.0 잠깐", "chat.update 9.0 답"]);
          // An answer right behind the first steps waits for them to land, so none stay beside it.
          steps.use({ text: "⏳ 둘" });
          await deliver({ text: "답 둘" });
          steps.release();
          assert.deepEqual(calls.splice(0), ["chat.postMessage 1.0 ⏳ 둘", "chat.update 9.0 답 둘"]);
          // Up for long: the user may have left, and only a new message notifies them.
          steps.use({ text: "⏳ 셋" });
          await settle();
          Date.now = () => realNow() + 5 * 60_000;
          await deliver({ text: "답 셋" });
          Date.now = realNow;
          steps.release();
          assert.deepEqual(calls.splice(0), ["chat.postMessage 1.0 ⏳ 셋", "chat.delete 9.0", "chat.postMessage 1.0 답 셋"]);
          // A turn that ends without an answer leaves no steps.
          steps.use({ text: "⏳ 넷" });
          await settle();
          steps.release();
          await settle();
          assert.deepEqual(calls.splice(0), ["chat.postMessage 1.0 ⏳ 넷", "chat.delete 9.0"]);
          // Slack refuses the update: the answer still arrives, once.
          steps.use({ text: "⏳ 다섯" });
          await settle();
          refuse = "chat.update";
          await deliver({ text: "답 다섯" });
          steps.release();
          assert.deepEqual(calls.splice(0), ["chat.postMessage 1.0 ⏳ 다섯", "chat.update 9.0 답 다섯", "chat.delete 9.0", "chat.postMessage 1.0 답 다섯"]);
          // Others read a channel: no steps there.
          broker.handle("g", iface.resources!["draft"]!, "guest:C1:1.0", "t2").use({ text: "⏳ 채널" });
          await settle();
          assert.deepEqual(calls.splice(0), []);
          // Cut by a restart: the next process takes them down.
          steps.use({ text: "⏳ 여섯" });
          await settle();
          refuse = "auth.test";
          await assert.rejects(start(() => undefined));
          stop();
          await settle();
          assert.deepEqual(calls.splice(0), ["chat.postMessage 1.0 ⏳ 여섯", "chat.delete 9.0"]);
        } finally {
          Date.now = realNow;
          globalThis.fetch = realFetch;
        }
      }
      // Right after a restart nothing remembers the talk's thread: a deploy result still goes into the one the owner last wrote
      // in, not under the DM's newest message (the bot's own stray post) or outside any thread.
      {
        const { createSlack } = await import("../../src/interfaces/slack.ts");
        const bot = (ts: string) => ({ ts, user: "B1", bot_id: "B" });
        const owner = (ts: string) => ({ ts, user: "U1" });
        const realFetch = globalThis.fetch;
        /** Where two answers land after a restart, given the channel's threads (each its root and replies). */
        const landing = async (address: string, talks: { ts: string }[][]) => {
          const { iface } = createSlack({ botToken: "t", appToken: "a", ownerId: "U1", log: () => {} });
          const sent: { method: string; thread: string | null }[] = [];
          globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
            const method = String(url).split("/").pop() ?? "";
            const body = new URLSearchParams(String(init?.body));
            sent.push({ method, thread: body.get("thread_ts") });
            const messages = method === "conversations.replies" ? talks.find((t) => t[0]?.ts === body.get("ts")) : talks.map((t) => ({ ...t[0], ...(t.length > 1 ? { latest_reply: t.at(-1)?.ts } : {}) }));
            return new Response(JSON.stringify({ ok: true, ts: "60.0", messages }));
          }) as typeof fetch;
          for (const text of ["배포됐어", "하나 더"]) await iface.deliver({ type: "message", payload: { text } } as never, { address } as never);
          assert.equal(sent.filter((s) => s.method === "conversations.history").length, 1);
          return sent.filter((s) => s.method === "chat.postMessage").map((s) => s.thread);
        };
        try {
          // An agent DM's thread has the bot's own root.
          assert.deepEqual(await landing("dm:D1", [[bot("50.0")], [owner("30.0"), bot("31.0")], [bot("10.0"), owner("39.0"), bot("40.0")]]), ["10.0", "10.0"]);
          // The bot's later reply in an old thread does not outrank what the owner wrote since.
          assert.deepEqual(await landing("dm:D1", [[owner("35.0")], [bot("10.0"), owner("20.0"), bot("40.0")]]), ["35.0", "35.0"]);
          // A code channel follows a person's reply into its thread, and answers a top-level message in the channel itself.
          assert.deepEqual(await landing("code:C9", [[owner("30.0")], [owner("10.0"), bot("11.0"), owner("40.0")]]), ["10.0", "10.0"]);
          assert.deepEqual(await landing("code:C9", [[owner("30.0"), bot("31.0")], [owner("10.0"), owner("20.0")]]), [null, null]);
        } finally {
          globalThis.fetch = realFetch;
        }
      }
      // What is remembered between events outlives the process, and the next one (built while the first still works) reads it
      // at its first use, not at construction: else it misses the last writes and undoes them with its own.
      {
        const { keepIn } = await import("../../src/durable/kept.ts");
        const { createSlack } = await import("../../src/interfaces/slack.ts");
        const { ElicitGate } = await import("../../src/mcp/elicit.ts");
        const { createTokenUsageObserver } = await import("../../src/observers/token-usage.ts");
        const dir = join(tmp, "kept");
        const next = keepIn(dir)<number>("m", 2);
        const old = keepIn(dir)<number>("m", 2);
        old.set("a", 1).set("b", 2).set("c", 3);
        assert.deepEqual(next.entries(), [["b", 2], ["c", 3]]);
        next.prune((v) => v === 2);
        assert.deepEqual(keepIn(dir)<number>("m").entries(), [["c", 3]]);
        // Keys that look like numbers (message ids) keep their insertion order: a JSON object sorts them, so the newest was dropped.
        next.set("9", 9).set("5", 5);
        assert.deepEqual(next.entries(), [["9", 9], ["5", 5]]);
        // A backup carries the rows still in the WAL, and a directory restored from it reads them.
        {
          const { mkdirSync } = await import("node:fs");
          const { runBackup } = await import("../../src/backup/backup.ts");
          const { execFileSync } = await import("node:child_process");
          const [out, restored] = [join(tmp, "kept-backup"), join(tmp, "kept-restored")];
          const made = await runBackup({ dataDir: dir, dest: { kind: "dir", path: out }, keep: 2 });
          assert.equal(made.ok, true, made.error);
          mkdirSync(restored);
          execFileSync("tar", ["-xzf", join(out, made.name ?? ""), "-C", restored]);
          assert.deepEqual(keepIn(restored)<number>("m").entries(), [["9", 9], ["5", 5]]);
          // A snapshot over the upload limit goes up in parts that join into the whole, a stale oversized one from a failed
          // upload is not sent again, and only the top folder of an excluded name is skipped, not one inside the memory.
          const { randomBytes } = await import("node:crypto");
          const [data, bucket, joined] = [join(tmp, "big-data"), join(tmp, "big-bucket"), join(tmp, "big-restored")];
          for (const d of [join(data, "karaoke"), join(data, "memory/karaoke"), join(data, "backups"), bucket, joined]) mkdirSync(d, { recursive: true });
          const noise = randomBytes(1200);
          writeFileSync(join(data, "karaoke/song.wav"), noise);
          writeFileSync(join(data, "memory/karaoke/note.md"), noise);
          const now = new Date("2026-01-02T00:00:00Z");
          writeFileSync(join(data, "backups/rhobot-2026-01-02.tar.gz"), "stale");
          const wrangler = async (args: string[]) => {
            // The bucket already has the expiry rule: adding it again fails, so it must be looked up instead.
            if (args[3] === "list") return "name: expire-snapshots";
            if (args[3] === "add") throw new Error("rule rejected");
            if (args[1] !== "object") return "";
            const bytes = readText(args[5]!);
            assert.ok(bytes.length <= 100, "a part over the limit");
            writeFileSync(join(bucket, args[3]!.split("/")[1]!), bytes);
            return "";
          };
          const sent = await runBackup({ dataDir: data, dest: { kind: "r2", bucket: "b" }, keep: 2, wrangler, partBytes: 100, now });
          assert.equal(sent.ok, true, sent.error);
          assert.equal(sent.error, undefined, "a rule that is already there is no warning");
          const parts = listDir(bucket).sort();
          assert.ok(parts.length > 1 && parts.every((p) => /^rhobot-2026-01-02\.tar\.gz\.\d+of\d+$/.test(p)), parts.join());
          writeFileSync(join(joined, "all.tar.gz"), Buffer.concat(parts.map((p) => readText(join(bucket, p)))));
          execFileSync("tar", ["-xzf", join(joined, "all.tar.gz"), "-C", joined]);
          assert.deepEqual(readText(join(joined, "memory/karaoke/note.md")), noise);
          assert.equal(existsSync(join(joined, "karaoke")), false);
          assert.deepEqual(listDir(join(data, "backups")), ["rhobot-2026-01-02.tar.gz"]);
        }
        // The channel question's 👀 still becomes ✅ when the answer is written by the process after the restart.
        const standby = createSlack({ botToken: "t", appToken: "a", keep: keepIn(dir), log: () => {} });
        keepIn(dir)<string[]>("slack-picked").set("guest:C1:1.0", ["1.2"]);
        const realFetch = globalThis.fetch;
        const reacted: string[] = [];
        globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
          if (String(url).includes("reactions.")) reacted.push(new URLSearchParams(String(init?.body)).get("timestamp") ?? "");
          return new Response(JSON.stringify({ ok: true, ts: "2.0" }));
        }) as typeof fetch;
        try {
          await standby.iface.deliver({ type: "message", payload: { text: "답" } } as never, { address: "guest:C1:1.0" } as never);
          await new Promise((r) => setTimeout(r, 10));
        } finally {
          globalThis.fetch = realFetch;
        }
        assert.deepEqual(reacted, ["1.2", "1.2"]);
        // An MCP confirmation asked, answered and used in three different processes.
        const gate = () => new ElicitGate({ keep: keepIn(dir) });
        const request = { server: "s", message: "copy?", schema: {} };
        assert.equal(gate().handle(request).action, "decline");
        const pending = gate().pendingFor("s");
        assert.ok(pending !== undefined);
        gate().stage("r1", pending);
        assert.equal(gate().resolve("r1", "허용"), true);
        assert.deepEqual([gate().handle(request).action, gate().handle(request).action], ["accept", "decline"]);
        // One usage.threshold per session, restarts or not.
        const raised: unknown[] = [];
        for (let i = 0; i < 2; i++) createTokenUsageObserver({ threshold: 0.5, keep: keepIn(dir), submit: (_s, e) => raised.push(e), log: () => {} }).report({ threadId: "t1", sessionId: "s1", usedTokens: 9, contextWindow: 10 });
        assert.equal(raised.length, 1);
      }
      // A sent file is uploaded into the question's thread with its caption; before, only the caption or "[파일 name]" showed.
      {
        const { createSlack } = await import("../../src/interfaces/slack.ts");
        const { iface } = createSlack({ botToken: "t", appToken: "a", log: () => {} });
        const file = { type: "file", payload: { content: "a,b", fileName: "x.csv", caption: "<b>표</b>", text: "[파일 x.csv]" } };
        const realFetch = globalThis.fetch;
        let denied = false;
        const sent: { url: string; body: string }[] = [];
        globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
          sent.push({ url: String(url), body: init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : String(init?.body) });
          return new Response(JSON.stringify(denied && String(url).includes("getUploadURL") ? { ok: false, error: "missing_scope" } : { ok: true, upload_url: "https://up.test/1", file_id: "F1" }));
        }) as typeof fetch;
        try {
          await iface.deliver(file as never, { address: "guest:C1:1.2" } as never);
          assert.deepEqual(sent.map((s) => s.url.split("/").pop()), ["files.getUploadURLExternal", "1", "files.completeUploadExternal"]);
          assert.equal(sent[1]?.body, "a,b");
          const done = JSON.parse(sent[2]?.body ?? "{}") as Record<string, unknown>;
          assert.deepEqual([done["channel_id"], done["thread_ts"], done["initial_comment"], done["files"]], ["C1", "1.2", "*표*", [{ id: "F1", title: "x.csv" }]]);
          // Without the scope the text still arrives and says the file is missing.
          denied = true;
          sent.length = 0;
          await iface.deliver(file as never, { address: "guest:C1:1.2" } as never);
          assert.ok(sent.at(-1)?.url.endsWith("chat.postMessage") && new URLSearchParams(sent.at(-1)?.body).get("text")?.includes("a,b"));
        } finally {
          globalThis.fetch = realFetch;
        }
      }
      // Block Kit blocks go out as one message, a refusal names the wrong field, and what is pressed comes back as words.
      {
        const { createSlack, slackPress } = await import("../../src/interfaces/slack.ts");
        const { blocksRefusal } = await import("../../src/threads/tools.ts");
        const { iface } = createSlack({ botToken: "t", appToken: "a", log: () => {} });
        const realFetch = globalThis.fetch;
        const sent: Record<string, unknown>[] = [];
        let bad = false;
        globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
          if (String(url).endsWith("chat.postMessage")) sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return new Response(JSON.stringify(bad ? { ok: false, error: "invalid_blocks", response_metadata: { messages: ["[ERROR] missing title"] } } : { ok: true }));
        }) as typeof fetch;
        try {
          const chart = [{ type: "data_visualization", title: "t", chart: { type: "pie", segments: [{ label: "a", value: 1 }] } }];
          const message = { type: "message", payload: { text: "요약", blocks: chart } };
          await iface.deliver(message as never, { address: "guest:C1:1.2" } as never);
          assert.deepEqual(sent.map((s) => [s["thread_ts"], s["text"], s["blocks"]]), [["1.2", "요약", chart]]);
          bad = true;
          await assert.rejects(async () => { await iface.deliver(message as never, { address: "guest:C1:1.2" } as never); }, /missing title/);
        } finally {
          globalThis.fetch = realFetch;
        }
        assert.ok(blocksRefusal([{ type: "layout", rows: [{ items: [{ block: { type: "alert" } }] }] }])?.includes("alert"));
        assert.ok(blocksRefusal([{ type: "actions", block_id: "decision:r1", elements: [] }]) !== undefined);
        assert.equal(blocksRefusal([{ type: "section", text: { type: "mrkdwn", text: "a" } }]), undefined);
        const press = (action: Record<string, unknown>, blocks: unknown[] = []) => slackPress({ type: "block_actions", user: { id: "U1" }, channel: { id: "C1" }, message: { ts: "2.0", thread_ts: "1.0", blocks }, actions: [{ action_ts: "3.0", ...action }] });
        assert.deepEqual(press({ action_id: "ask_user_question_submit", value: '{"어디?":"Staging","왜?":""}' }), { user: "U1", channel: "C1", ts: "2.0", threadTs: "1.0", at: "3.0", text: "[질문 답]\n- 어디?: Staging\n- 왜?: (건너뜀)" });
        assert.ok(press({ action_id: "pick", value: "row-3", text: { type: "plain_text", text: "고르기" } })?.text.includes("row-3"));
        assert.equal(press({ action_id: "decision:0", block_id: "decision:r1", value: "deploy" }), undefined);
        assert.equal(press({ action_id: "open" }, [{ type: "actions", elements: [{ type: "button", action_id: "open", url: "https://a.test" }] }]), undefined);
      }
      // An answered question never stands without a reaction: ✅ has landed before 👀 comes off, even when Slack is slow with it.
      {
        const { seenToDone } = await import("../../src/interfaces/slack.ts");
        const on = new Set(["eyes"]);
        let fewest = on.size;
        await seenToDone(async (method, body) => {
          if (method === "reactions.add") await new Promise((r) => setTimeout(r, 5));
          if (method === "reactions.add") on.add(String(body["name"]));
          else on.delete(String(body["name"]));
          fewest = Math.min(fewest, on.size);
        }, "C1", "1.2");
        assert.deepEqual([[...on], fewest], [["white_check_mark"], 1]);
      }
      // The lounge speaks on its own only on the plain cron: weekdays 15:00 Seoul, the news on Wednesday, nothing otherwise.
      const at = (iso: string) => Date.parse(iso);
      assert.equal(loungeCron(at("2026-12-21T06:00:00Z")), "chatter"); // Mon 15:00 KST
      assert.equal(loungeCron(at("2026-12-23T06:00:30Z")), "news"); // Wed 15:00 KST
      assert.equal(loungeCron(at("2026-12-21T06:01:00Z")), undefined);
      assert.equal(loungeCron(at("2026-12-21T04:00:00Z")), undefined);
      assert.equal(loungeCron(at("2026-12-26T06:00:00Z")), undefined); // Sat
      let fires = 0;
      for (let t = at("2026-12-21T00:00:00Z"); t < at("2026-12-22T00:00:00Z"); t += 60_000) if (loungeCron(t) !== undefined) fires++;
      assert.equal(fires, 1);
      // A message nobody @mentioned is the bot's only when the judge says so; an unclear answer keeps the bot quiet.
      const { parseAddressed, addressedPrompt, claudeAddressed } = await import("../../src/interfaces/slack-addressed.ts");
      const judged = [{ from: "마리", text: "배포는 금요일이에요", self: true }, { from: "kim", text: "그럼 롤백은요?", fresh: true }];
      assert.equal(parseAddressed('{"addressed": 2}', judged), 1);
      // None, a message already read, one that is not there, no JSON.
      for (const unclear of ['{"addressed": 0}', '{"addressed": 1}', '{"addressed": 9}', "yes"]) assert.equal(parseAddressed(unclear, judged), undefined);
      const judgePrompt = addressedPrompt(judged, "이오치 마리");
      assert.ok(judgePrompt.includes("이오치 마리 (the bot): 배포는 금요일이에요") && judgePrompt.trimEnd().endsWith("[2] kim: 그럼 롤백은요?"));
      let judgeBody = "";
      const judge = claudeAddressed({ oauthToken: "t", fetchImpl: (async (_url: unknown, init?: { body?: unknown }) => { judgeBody = String(init?.body); return new Response(JSON.stringify({ content: [{ type: "text", text: '{"addressed": 1}' }] })); }) as typeof fetch });
      assert.equal(await judge([{ from: "kim", text: "마리야 이거 알아?", fresh: true }], "이오치 마리"), 0);
      assert.ok(judgeBody.includes("마리야 이거 알아?"));
      // A channel is a live chat: the bot answers a talk once it has gone quiet, having read all of it, not each message.
      {
        const { createSlack } = await import("../../src/interfaces/slack.ts");
        const { dueAt, QUIET } = await import("../../src/interfaces/slack-quiet.ts");
        const { KeptMap } = await import("../../src/durable/kept.ts");
        const line = (user: string, ts: string) => ({ ts, user, text: "t" });
        assert.equal(dueAt({ channel: "C", since: 0, last: 1000, said: [line("a", "1"), line("a", "2")] }), 1000 + QUIET.solo);
        assert.equal(dueAt({ channel: "C", since: 0, last: 1000, said: [line("a", "1"), line("b", "2")] }), 1000 + QUIET.group);
        assert.equal(dueAt({ channel: "C", since: 0, last: QUIET.max, said: [line("a", "1"), line("b", "2")] }), QUIET.max);

        const [realFetch, realSocket] = [globalThis.fetch, globalThis.WebSocket];
        let hear: ((msg: { data: string }) => void) | undefined;
        const thread: Record<string, unknown>[] = [];
        globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
          const body = new URLSearchParams(String(init?.body));
          const method = String(url).split("/").pop();
          // Two pages: the latest messages are on the last one.
          const messages = method !== "conversations.replies" ? [] : body.get("cursor") === "p2" ? thread.slice(1) : thread.slice(0, 1);
          return new Response(JSON.stringify({ ok: true, url: "wss://x.test/", user_id: "UBOT", messages, ...(method === "conversations.replies" && body.get("cursor") === null ? { response_metadata: { next_cursor: "p2" } } : {}) }));
        }) as typeof fetch;
        globalThis.WebSocket = class {
          addEventListener(type: string, fn: (msg: { data: string }) => void) {
            if (type === "message") hear = fn;
          }
          send() {}
          close() {}
        } as unknown as typeof WebSocket;
        const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
        const maps = new Map<string, InstanceType<typeof KeptMap>>();
        const keep = ((name: string) => maps.get(name) ?? maps.set(name, new KeptMap(name)).get(name)) as never;
        type Got = { messageId: string; text: string; threadTs: string; addressed?: boolean; threadContext?: { text: string; new?: boolean }[] };
        const got: Got[] = [];
        let judgedNow: number | undefined;
        let judgements = 0;
        const open = () => createSlack({ botToken: "t", appToken: "a", ownerId: "U1", keep, log: () => {}, quiet: { solo: 60, group: 60, max: 5_000 }, addressed: async () => (judgements++, judgedNow) });
        const submit = (_s: string, e: { payload?: unknown }) => void got.push(e.payload as Got);
        const say = (user: string, ts: string, text: string) => {
          const event = { user, ts, text, channel: "C1", thread_ts: "1.0" };
          thread.push(event);
          hear?.({ data: JSON.stringify({ type: "events_api", payload: { event: { ...event, type: text.includes("<@UBOT>") ? "app_mention" : "message", channel_type: "channel" } } }) });
        };
        let slack = open();
        try {
          await slack.start(submit as never);
          thread.push({ user: "U9", ts: "1.0", text: "첫 글" });
          say("U1", "2.0", "<@UBOT> 이거 봐 줘");
          await wait(20);
          say("U2", "3.0", "아 그거 말고");
          await wait(20);
          say("U1", "4.0", "두 번째 거");
          await wait(30);
          assert.equal(got.length, 0);
          await wait(120);
          // One answer for three messages, to the mention, with the whole thread, what is unread marked.
          assert.deepEqual(got.map((g) => [g.messageId, g.text.trim(), g.threadTs]), [["2.0", "이거 봐 줘", "1.0"]]);
          assert.deepEqual(got[0]?.threadContext?.map((l) => [l.text.trim(), l.new === true]), [["첫 글", false], ["이거 봐 줘", true], ["아 그거 말고", true], ["두 번째 거", true]]);
          // People go on among themselves in a thread the bot spoke in: one judgement for all of it, and no answer.
          thread.push({ user: "UBOT", ts: "5.0", text: "답" });
          got.length = 0;
          say("U1", "6.0", "점심?");
          say("U2", "7.0", "좋아");
          await wait(150);
          assert.deepEqual([got.length, judgements], [0, 1]);
          // The judge names the message said to the bot, not simply the last one.
          judgedNow = 7;
          say("U1", "8.0", "마리야 근거는?");
          say("U2", "9.0", "나도 궁금");
          await wait(150);
          assert.deepEqual(got.map((g) => [g.messageId, g.addressed]), [["8.0", true]]);
          // A restart while the talk was still going: the next process answers it, once.
          got.length = 0;
          say("U1", "10.0", "<@UBOT> 하나 더");
          await wait(10);
          slack.stop();
          await wait(120);
          assert.equal(got.length, 0);
          slack = open();
          await slack.start(submit as never);
          await wait(150);
          assert.deepEqual(got.map((g) => g.messageId), ["10.0"]);
        } finally {
          slack.stop();
          globalThis.fetch = realFetch;
          globalThis.WebSocket = realSocket;
        }
      }
      // 01:00 UTC Monday is 10:00 Monday in Seoul.
      assert.deepEqual(seoulClock(Date.UTC(2026, 11, 14, 1)), { day: "2026-12-14", hour: 10, minute: 600, weekday: 1 });
      // A lounge post without a thread goes to the channel itself.
      const posted = slackRule(() => "main-1", () => {}).evaluate({ source: "Slack", type: "slack.mention", payload: { channel: "C1", guest: true } } as never);
      assert.deepEqual(posted, { route: { newThread: { interface: "Slack", address: "guest:C1" } } });
      // A decision's buttons carry the request and the full option, so the click answers it with no state kept (a long label is cut, the choice is not).
      const long = "아주 ".repeat(30) + "긴 선택지";
      const block = slackButtons({ id: "req-9", options: ["deploy", long] }, { text: "열기", url: "https://x.dev" }) as { block_id: string; elements: { action_id: string; value?: string; url?: string; text: { text: string } }[] };
      assert.equal(block.block_id, "decision:req-9");
      assert.deepEqual(block.elements.map((e) => e.action_id), ["decision:0", "decision:1", "link"]);
      assert.ok((block.elements[1]?.text.text.length ?? 0) <= 75);
      assert.equal(slackButtons(undefined, undefined), undefined);
      const click = slackDecision({ type: "block_actions", user: { id: "U1" }, channel: { id: "D1" }, message: { ts: "9.9", text: "배포할까?" }, actions: [{ action_id: "decision:1", block_id: "decision:req-9", value: block.elements[1]?.value }] });
      assert.deepEqual(click && { requestId: click.requestId, choice: click.choice, channel: click.channel, ts: click.ts }, { requestId: "req-9", choice: long, channel: "D1", ts: "9.9" });
      assert.equal(slackDecision({ type: "block_actions", user: { id: "U1" }, channel: { id: "D1" }, message: { ts: "9.9" }, actions: [{ action_id: "link", block_id: "link:1" }] }), undefined);
      assert.equal(htmlToSlack("<i>한글</i>조사 <b>굵게</b>는 **둘**도"), "_한글_​조사 *굵게*​는 *둘*​도");
      assert.equal(htmlToSlack("앞<b>뒤</b>"), "앞​*뒤*");
      assert.equal(slackRichText("*굵게* 그대로"), undefined);
      assert.deepEqual(slackRichText(htmlToSlack("<i>한글</i>조사 &lt;3 <a href=\"https://x.dev\">글</a>")), { type: "rich_text", elements: [{ type: "rich_text_section", elements: [
        { type: "text", text: "한글", style: { italic: true } }, { type: "text", text: "조사 <3 " }, { type: "link", url: "https://x.dev", text: "글" },
      ] }] });
      // A quote or a code block in a rich_text answer showed its "> " and inline code instead of a quote bar and a code box.
      assert.deepEqual(slackRichText(htmlToSlack("<b>결론</b>은\n<blockquote>인용 <b>둘</b>\n셋</blockquote>\n끝\n<pre><code>a &lt; b\n  c</code></pre>\n뒤")), { type: "rich_text", elements: [
        { type: "rich_text_section", elements: [{ type: "text", text: "결론", style: { bold: true } }, { type: "text", text: "은" }] },
        { type: "rich_text_quote", elements: [{ type: "text", text: "인용 " }, { type: "text", text: "둘", style: { bold: true } }, { type: "text", text: "\n셋" }] },
        { type: "rich_text_section", elements: [{ type: "text", text: "끝" }] },
        { type: "rich_text_preformatted", elements: [{ type: "text", text: "a < b\n  c" }] },
        { type: "rich_text_section", elements: [{ type: "text", text: "뒤" }] },
      ] });
      // A footnote written as "name (url)" or a bare URL under a rich_text answer showed as dead text, not a link.
      assert.equal(htmlToSlack("끊을 수 있어요¹.\n\n¹ 설정 가이드 (https://x.dev/a.html)"), "끊을 수 있어요¹.\n\n¹ <https://x.dev/a.html|설정 가이드>");
      assert.equal(htmlToSlack("[글](https://x.dev/b)"), "<https://x.dev/b|글>");
      assert.equal(htmlToSlack("¹ &lt;https://x.dev/d|가이드&gt; &lt;3"), "¹ <https://x.dev/d|가이드> &lt;3");
      assert.deepEqual(slackRichText(htmlToSlack("<b>콘솔</b>에서 https://x.dev/c.")), { type: "rich_text", elements: [{ type: "rich_text_section", elements: [
        { type: "text", text: "콘솔", style: { bold: true } }, { type: "text", text: "에서 " }, { type: "link", url: "https://x.dev/c" }, { type: "text", text: "." },
      ] }] });
      assert.equal(htmlToSlack("<b>결론</b> <a href=\"https://x.dev/a\">글</a> <code>x</code> &lt;3 <!channel> <!here|here> <!subteam^S1>"), "*결론* <https://x.dev/a|글> `x` &lt;3 @channel @here @group");
      assert.equal(slackToPlain("<@UBOT> 이거 <https://a.dev|봐> &amp; 요약", "UBOT"), "이거 봐 (https://a.dev) & 요약");
      // A permalink names its message: p + 16 digits is the ts with the dot after ten; thread_ts names the thread a reply sits in.
      const { parsePermalink } = await import("../../src/interfaces/slack.ts");
      assert.deepEqual(parsePermalink("https://team.slack.com/archives/C0ABC/p1797394048410839"), { channel: "C0ABC", ts: "1797394048.410839" });
      assert.deepEqual(parsePermalink("https://team.slack.com/archives/C0ABC/p1797394048410839?thread_ts=1797390000.000100&cid=C0ABC"), { channel: "C0ABC", ts: "1797394048.410839", threadTs: "1797390000.000100" });
      assert.equal(parsePermalink("https://team.slack.com/messages/general"), undefined);
      // The guest gate names the channel that is read: a second /archives/ in the query passed as this channel while another was read.
      const { permalinkChannel } = await import("../../src/threads/tools.ts");
      assert.equal(permalinkChannel("https://team.slack.com/archives/C0ABC/p1797394048410839?thread_ts=1797390000.000100"), "C0ABC");
      for (const other of ["https://team.slack.com/archives/C0OTHER?x=/archives/C0ABC/p1797394048410839", "https://team.slack.com/archives/C0OTHER#/archives/C0ABC/p1797394048410839", "https://team.slack.com/archives/C0ABC"]) assert.equal(permalinkChannel(other), undefined);
      // A channel link reads the channel's latest talk, oldest first; before, only a message whose link was at hand could be read.
      {
        const { createSlack } = await import("../../src/interfaces/slack.ts");
        const slack = createSlack({ botToken: "t", appToken: "a", log: () => {} });
        const realFetch = globalThis.fetch;
        const asked: string[] = [];
        globalThis.fetch = (async (url: unknown) => {
          asked.push(String(url).split("/").pop() ?? "");
          return new Response(JSON.stringify({ ok: true, messages: [{ ts: "2.0", username: "b", text: "둘" }, { ts: "1.0", username: "a", text: "하나", reply_count: 3 }] }));
        }) as typeof fetch;
        try {
          const got = (await slack.read("https://team.slack.com/archives/C0ABC")) as { messages: { text: string; ts?: string; replies?: number }[] };
          assert.deepEqual(got.messages.map((m) => [m.text, m.ts, m.replies]), [["하나", "1.0", 3], ["둘", "2.0", undefined]]);
          await slack.read("https://team.slack.com/archives/C0ABC/p1797394048410839");
          assert.deepEqual(asked, ["conversations.history", "conversations.replies"]);
        } finally {
          globalThis.fetch = realFetch;
        }
      }
      // A profile photo by id or by name: an exact name wins, an ambiguous one is asked back, and the bot token stays off the photo's CDN.
      {
        const { createSlack } = await import("../../src/interfaces/slack.ts");
        const slack = createSlack({ botToken: "t", appToken: "a", log: () => {} });
        const realFetch = globalThis.fetch;
        const member = (id: string, name: string, extra: object = {}) => ({ id, name: id.toLowerCase(), profile: { display_name: name, image_512: `https://cdn.test/${id}.png` }, ...extra });
        const [kim, kimchi, gone] = [member("U0000001", "Kim"), member("U0000002", "Kimchi"), member("U0000003", "Kim", { deleted: true })];
        const photoInits: unknown[] = [];
        globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
          if (String(url).startsWith("https://cdn.test/")) {
            photoInits.push(init);
            return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } });
          }
          if (String(url).endsWith("users.info")) return new Response(JSON.stringify({ ok: true, user: kimchi }));
          const second = String(init?.body).includes("cursor=next");
          return new Response(JSON.stringify({ ok: true, members: second ? [kimchi, gone] : [kim], response_metadata: { next_cursor: second ? "" : "next" } }));
        }) as typeof fetch;
        try {
          assert.deepEqual((await slack.profile("<@U0000002>")).photo, { data: "AQID", mimeType: "image/png" });
          assert.equal((await slack.profile("@kim")).user.id, "U0000001");
          assert.equal((await slack.profile("chi")).user.id, "U0000002");
          await assert.rejects(slack.profile("ki"), /U0000001.*U0000002/);
          await assert.rejects(slack.profile("lee"), /no Slack member/);
          assert.deepEqual(photoInits, [undefined, undefined, undefined]);
        } finally {
          globalThis.fetch = realFetch;
        }
      }
      // The owner's DM hands out the search token under assistant_thread, a mention at the top: with only the top read, links to channels the bot is not in failed right after a DM.
      {
        const { createSlack } = await import("../../src/interfaces/slack.ts");
        const [realFetch, realSocket] = [globalThis.fetch, globalThis.WebSocket];
        const tokens: (string | null)[] = [];
        let hear: ((msg: { data: string }) => void) | undefined;
        let searched = "";
        globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
          if (String(url).endsWith("conversations.replies")) return new Response(JSON.stringify({ ok: false, error: "not_in_channel" }));
          if (String(url).endsWith("assistant.search.context")) {
            searched = decodeURIComponent(String(init?.body));
            // As Slack does: a bot's post comes only when bots are asked for.
            if (/include_bots"?[=:]true/.test(searched)) return new Response(JSON.stringify({ ok: true, results: { messages: [{ channel_id: "C0ABC", message_ts: "1797394048.410839", content: "", blocks: [{ type: "image", alt_text: "그래프" }] }] } }));
          }
          if (String(url).endsWith("assistant.search.context")) tokens.push(/action_token"?[=:]"?([\w.-]+)/.exec(String(init?.body))?.[1] ?? null);
          return new Response(JSON.stringify({ ok: true, url: "wss://x.test/", user_id: "UBOT" }));
        }) as typeof fetch;
        globalThis.WebSocket = class {
          addEventListener(type: string, fn: (msg: { data: string }) => void) {
            if (type === "message") hear = fn;
          }
          send() {}
          close() {}
        } as unknown as typeof WebSocket;
        const ring = new Map<string, string>();
        const secrets = { get: async (n: string) => ring.get(n), set: async (n: string, v: string) => void ring.set(n, v) };
        const slack = createSlack({ botToken: "t", appToken: "a", ownerId: "U1", secrets, log: () => {} });
        try {
          await slack.start(() => true);
          const say = (event: Record<string, unknown>) => hear?.({ data: JSON.stringify({ type: "events_api", payload: { event: { user: "U1", text: "hi", ...event } } }) });
          say({ type: "message", channel_type: "im", channel: "D1", ts: "1.0", assistant_thread: { action_token: "dm.1" } });
          await slack.search("q");
          say({ type: "app_mention", channel: "C1", ts: "2.0", action_token: "mention.2" });
          await slack.search("q");
          // After a restart the search works before the owner says anything.
          await createSlack({ botToken: "t", appToken: "a", ownerId: "U1", secrets, log: () => {} }).search("q");
          assert.deepEqual(tokens, ["dm.1", "mention.2", "mention.2"]);
          // A linked bot post in a channel the bot is not in: read with bots included, held to that channel.
          const linked = (await slack.read("https://team.slack.com/archives/C0ABC/p1797394048410839")) as { messages: { text: string }[] };
          assert.deepEqual(linked.messages.map((m) => m.text), ["그래프"]);
          assert.ok(searched.includes("in:<#C0ABC>"), searched);
          await new Promise((r) => setTimeout(r, 10));
        } finally {
          slack.stop();
          globalThis.fetch = realFetch;
          globalThis.WebSocket = realSocket;
        }
      }
      // A mention sent while the bot was restarting is caught up on connect: unanswered ones only, never twice.
      const { missedMentions } = await import("../../src/interfaces/slack.ts");
      const ms = [
        { ts: "10.0", user: "U1", text: "<@UBOT> 안녕" },
        { ts: "11.0", user: "U2", text: "<@UBOT> 답한 거" },
        { ts: "12.0", user: "U3", text: "멘션 아님" },
        { ts: "13.0", user: "U4", text: "<@UBOT> 이미 받은 거" },
        { ts: "14.0", user: "UBOT", text: "<@UBOT> 나" },
      ];
      const replied = { ts: "11.5", user: "UBOT", text: "네" };
      const missed = missedMentions(ms, (m) => (m["ts"] === "11.0" ? [ms[1]!, replied] : [m]), "UBOT", undefined, (ts) => ts === "13.0");
      assert.deepEqual(missed.map((m) => m["ts"]), ["10.0"]);
      const rule = slackRule(() => "main-1", () => {});
      const mention = rule.evaluate({ id: "e1", type: "slack.mention", source: "Slack", payload: { channel: "C1", threadTs: "1.2", guest: true, text: "q" }, createdAt: "" } as Event);
      assert.deepEqual(mention, { route: { newThread: { interface: "Slack", address: "guest:C1:1.2" } } });
      const dm = rule.evaluate({ id: "e2", type: "slack.message", source: "Slack", payload: { channel: "D1", text: "hi" }, createdAt: "" } as Event);
      assert.deepEqual(dm, { route: { thread: "main-1" } });
      // A guest thread gets only the read tools: no memory, recall, agenda, schedules or writes, whatever deps the host has.
      const { toolCatalog } = await import("../../src/threads/tools.ts");
      const { GUEST_TOOLS, isGuestOrigin } = await import("../../src/threads/guest.ts");
      assert.equal(isGuestOrigin({ interface: "Slack", address: "guest:C1:1.2" }), true);
      assert.equal(isGuestOrigin({ interface: "Slack", address: "dm:D1" }), false);
      const noop = () => { throw new Error("unused"); };
      const guestTools = toolCatalog({ tools: { guest: true, handoff: noop, exit: () => {}, startMessage: () => {}, sendMessage: noop, progress: noop, sendFile: noop, react: noop, sendSticker: noop, schedule: noop, listSchedules: noop, cancelSchedule: noop, listThreads: noop, requestInput: noop, requestDecision: noop, showUi: noop } as never, threadId: "g1", deps: {} });
      const names = guestTools.map((t) => t.name);
      assert.ok(names.length > 0 && names.every((n) => GUEST_TOOLS.has(n)), `guest tools: ${names.join(",")}`);
      assert.ok(!names.includes("schedule") && !names.includes("mail_unsubscribe") && names.includes("send_message"));
      // A guest draws from numbers only: no file path reaches it, and its words are escaped in the picture.
      assert.ok(names.includes("send_chart") && !names.includes("send_file") && !names.includes("send_blocks"));
      // The owner's DM draws too, not only a channel mention; blocks only where the chat is Slack.
      const drawing = (extra: object) => toolCatalog({ tools: { ...extra, handoff: noop, sendFile: noop, sendMessage: noop, requestDecision: noop } as never, threadId: "d1", deps: {} }).map((t) => t.name).filter((n) => n === "send_chart" || n === "send_blocks");
      assert.deepEqual(drawing({ work: true, sendBlocks: noop }), ["send_chart", "send_blocks"]);
      assert.deepEqual(drawing({ guest: true, sendBlocks: noop }), ["send_chart", "send_blocks"]);
      assert.deepEqual(drawing({ work: true }), ["send_chart"]);
      {
        // Bytes that are not UTF-8 (a MIDI file) reach the user unchanged; a name with a folder in it is refused.
        const sent: { path?: string; fileName?: string }[] = [];
        const sendFile = toolCatalog({ tools: { handoff: noop, sendMessage: noop, requestDecision: noop, sendFile: (f: { path?: string; fileName?: string }) => { sent.push(f); return {}; } } as never, threadId: "d1", deps: {} }).find((t) => t.name === "send_file")!;
        const bytes = Buffer.from([0x4d, 0x54, 0x90, 0xff, 0x2f, 0x00]);
        const [home, own] = [process.env["HOME"], await mkdtemp(join(tmpdir(), "sent-"))];
        process.env["HOME"] = own;
        await sendFile.run({ content_base64: bytes.toString("base64"), file_name: "a.mid" });
        assert.equal(sent[0]?.fileName, "a.mid");
        assert.deepEqual(readText(sent[0]!.path!), bytes);
        await assert.rejects(async () => sendFile.run({ content_base64: "AAAA", file_name: "../a.mid" }), /file_name/);
        await assert.rejects(async () => sendFile.run({ content_base64: "not base64!", file_name: "a.mid" }), /base64/);
        // A credential inside the encoded bytes is refused as it is in plain content, and nothing goes out.
        const hidden = Buffer.from(`\x00\xff key 123456789:${"AA"}${"b".repeat(33)}\n`, "latin1").toString("base64");
        await assert.rejects(async () => sendFile.run({ content_base64: hidden, file_name: "a.mid" }), /credential gate/);
        assert.equal(sent.length, 1);
        // What was sent stays as it was sent, under its name, though the original is written over and then deleted.
        const film = join(own, "film.mp4");
        writeFileSync(film, "first");
        await sendFile.run({ path: film });
        writeFileSync(film, "second");
        await rm(film);
        assert.equal(readText(sent[1]!.path!, "utf8"), "first");
        assert.ok(sent[1]!.path!.endsWith("/film.mp4"));
        process.env["HOME"] = home;
        await rm(own, { recursive: true, force: true });
      }
      {
        const { chartSvg, ticks } = await import("../../src/media/chart.ts");        assert.deepEqual(ticks(54, 65), [52.5, 55, 57.5, 60, 62.5, 65]);
        assert.deepEqual(ticks(5, 5).length > 1, true);
        const { svg } = chartSvg({ kind: "scatter", title: "<script>", series: [{ name: "a", points: [{ x: 1.4, y: 59, label: "low" }, { x: 11.5, y: 65, label: "max" }] }] });
        assert.ok(svg.includes("&lt;script&gt;") && !svg.includes("<script>") && svg.includes(">low<") && !svg.includes("NaN"));
        assert.throws(() => chartSvg({ kind: "scatter", title: "t", series: [{ name: "a", points: [{ x: "월", y: 1 }] }] }), /number/);
        for (const kind of ["bar", "line"] as const) assert.ok(!chartSvg({ kind, title: "t", series: [{ name: "a", points: [{ x: "월", y: 0 }] }] }).svg.includes("NaN"), kind);
        // A long line is a curve: a dot only where a point is labelled.
        const hourly = Array.from({ length: 150 }, (_, i) => ({ x: i - 150, y: i, ...(i === 149 ? { label: "end" } : {}) }));
        assert.equal(chartSvg({ kind: "line", title: "t", series: [{ name: "a", points: hourly }] }).svg.split("<circle").length - 1, 1);
      }
      // A guest reads Slack only in its own channel, and a wish to improve rhobot becomes an agenda item the owner decides on.
      {
        const added: { implementable?: boolean }[] = [];
        const guestTools2 = (owner: boolean) => toolCatalog({ tools: { guest: true, guestChannel: "C1", ...(owner ? { guestIsOwner: true } : {}), handoff: noop, exit: () => {}, startMessage: () => {}, sendMessage: noop, progress: noop, sendFile: noop, react: noop, sendSticker: noop, schedule: noop, listSchedules: noop, cancelSchedule: noop, listThreads: noop, requestInput: noop, requestDecision: noop, showUi: noop } as never, threadId: "g1", deps: { slack: { read: async (url: string) => ({ read: url }) }, drive: { agendaAdd: (_t: string, spec: { implementable?: boolean }) => (added.push(spec), { id: "a1" }) } } as never });
        const read = guestTools2(false).find((t) => t.name === "slack_read");
        assert.ok(read !== undefined);
        assert.deepEqual(await read.run({ url: "https://x.slack.com/archives/C1/p1797394048410839" }), { read: "https://x.slack.com/archives/C1/p1797394048410839" });
        assert.ok("error" in (await read.run({ url: "https://x.slack.com/archives/C2/p1797394048410839" }) as object));
        await guestTools2(false).find((t) => t.name === "improve_request")?.run({ what: "w", why: "y" });
        await guestTools2(true).find((t) => t.name === "improve_request")?.run({ what: "w", why: "y" });
        // Channel text shapes the request even when the owner asks, so it is never auto-built; and a thread files at most 3.
        assert.deepEqual(added.map((s) => s.implementable), [false, false]);
        await guestTools2(false).find((t) => t.name === "improve_request")?.run({ what: "w", why: "y" });
        const fourth = await guestTools2(false).find((t) => t.name === "improve_request")?.run({ what: "w", why: "y" });
        assert.equal(added.length, 3);
        assert.ok("error" in (fourth as object));
      }
      // The user's company Slack DM is work-only: personal memory and other chats stay out, unless shared from another chat.
      const { isWorkOrigin, isPersonalPath } = await import("../../src/threads/guest.ts");
      const { workRecall } = await import("../../src/threads/tools.ts");
      assert.equal(isWorkOrigin({ interface: "Slack", address: "dm:D1" }), true);
      assert.equal(isWorkOrigin({ interface: "Slack", address: "guest:C1:1.2" }), false);
      assert.equal(isWorkOrigin({ interface: "Telegram", address: "dm:D1" }), false);
      const workNames = toolCatalog({ tools: { work: true, handoff: noop, exit: () => {}, startMessage: () => {}, sendMessage: noop, progress: noop, sendFile: noop, react: noop, sendSticker: noop, schedule: noop, listSchedules: noop, cancelSchedule: noop, listThreads: noop, requestInput: noop, requestDecision: noop, showUi: noop } as never, threadId: "w1", deps: {} }).map((t) => t.name);
      assert.ok(!workNames.includes("mail_unsubscribe") && !workNames.includes("work_share") && workNames.includes("schedule"), `work tools: ${workNames.join(",")}`);
      const plainNames = toolCatalog({ tools: { handoff: noop, exit: () => {}, startMessage: () => {}, sendMessage: noop, progress: noop, sendFile: noop, react: noop, sendSticker: noop, schedule: noop, listSchedules: noop, cancelSchedule: noop, listThreads: noop, requestInput: noop, requestDecision: noop, showUi: noop } as never, threadId: "t1", deps: {} }).map((t) => t.name);
      assert.ok(plainNames.includes("work_share"));
      const fakeRecall = { name: "recall", description: "", shape: {}, run: async () => [{ path: "finance/x.md" }, { path: "research/y.md" }, { path: "taste/vn/z.md" }] } as never;
      const wr = workRecall(fakeRecall, "w1");
      assert.deepEqual(await wr.run({ source: "memory", query: "q" }), [{ path: "research/y.md" }]);
      assert.ok(/personal memory/.test(JSON.stringify(await wr.run({ source: "memory", path: "./finance/x.md" }))));
      assert.ok(/only its own conversation/.test(JSON.stringify(await wr.run({ all_threads: true }))));
      assert.ok(/only its own conversation/.test(JSON.stringify(await wr.run({ thread: "other" }))));
      assert.ok(Array.isArray(await wr.run({ thread: "w1" })));
      assert.equal(isPersonalPath("research/a.md"), false);
      const share = toolCatalog({ tools: { handoff: noop, exit: () => {}, startMessage: () => {}, sendMessage: noop, progress: noop, sendFile: noop, react: noop, sendSticker: noop, schedule: noop, listSchedules: noop, cancelSchedule: noop, listThreads: noop, requestInput: noop, requestDecision: noop, showUi: noop } as never, threadId: "t1", deps: {} }).find((t) => t.name === "work_share")!;
      await share.run({ path: "taste/vn/z.md" });
      assert.equal(isPersonalPath("taste/vn/z.md"), false);
      assert.equal(isPersonalPath("taste/vn/other.md"), true);
    }

    // Regression caught: user corrections stay one-off block lines and never escalate into a structural fix.
    assert.throws(() => mem.correctionLog({ kind: "Bad Kind", what: "w", rule: "r" }), /bad correction kind/);
    const t0 = new Date("2026-12-01T00:00:00Z");
    const first = mem.correctionLog({ kind: "message-tone", what: "너무 길어", rule: "결과 한 줄" }, t0);
    assert.ok(!first.escalate && first.openSinceFix === 1, JSON.stringify(first));
    const second = mem.correctionLog({ kind: "message-tone", what: "음슴체 싫어", rule: "끝맺는 반말" }, new Date("2026-12-02T00:00:00Z"));
    assert.ok(second.escalate && second.openSinceFix === 2 && /Fix it now/.test(second.advice) && /highest layer/.test(second.advice), JSON.stringify(second));
    assert.throws(() => mem.correctionResolve("nope", "abc"), /no correction/);
    mem.correctionResolve("message-tone", "fd4292c2", undefined, new Date("2026-12-03T00:00:00Z"));
    assert.ok(mem.correctionStats()[0]?.openSinceFix === 0 && mem.correctionStats()[0]?.recurredAfterFix === false);
    // Regression caught: correction_stats returned every kind with its last rules and outgrew a tool result, so the open kinds went unread.
    {
      const d = mem.correctionDigest() as { open: unknown[]; settled: { kind: string; rule: string; recent?: unknown }[] };
      assert.equal(d.open.length, 0, "a fixed kind is not open");
      assert.ok(d.settled[0]?.kind === "message-tone" && d.settled[0].rule === "끝맺는 반말" && d.settled[0].recent === undefined, JSON.stringify(d));
      assert.equal((mem.correctionDigest("message-tone") as { recent: unknown[] }).recent.length, 2);
      assert.throws(() => mem.correctionDigest("nope"), /no correction/);
    }
    const back = mem.correctionLog({ kind: "message-tone", what: "또 길어", rule: "r" }, new Date("2026-12-04T00:00:00Z"));
    assert.ok(back.escalate && back.recurredAfterFix && /did not hold/.test(back.advice), JSON.stringify(back));

    // Regression caught: a correction right after a skill was used never reaches that skill's stats.
    assert.ok(back.skills === undefined, "a correction with no skill read in the 30 minutes before credits nothing");
    mem.skillRead("jira-release");
    const credited = mem.correctionLog({ kind: "release-format", what: "표 빠졌어", rule: "릴리스 노트엔 표" });
    assert.ok(credited.skills?.includes("jira-release") && /skill_patch it now/.test(credited.advice), JSON.stringify(credited));
    mem.skillRead("jira-release", { threadId: "t-a" });
    assert.deepEqual([mem.skillsReadBy("t-a", 0), mem.skillsReadBy("t-b", 0), mem.skillsReadBy("t-a", Date.now() + 60_000)], [["jira-release"], [], []]);
    const rel = mem.skillStats().find((s) => s.name === "jira-release");
    assert.ok(rel !== undefined && rel.corrections === 1 && rel.flags.includes("corrected-since-edit"), JSON.stringify(rel));
  }

  // w. Regression caught: the JS sandbox leaks host access or fails to stop runaway code.
  {
    const { runSandbox } = await import("../../src/sandbox/sandbox.ts");
    const ok = await runSandbox("console.log('hi'); const r = await tools.add({a:1,b:2}); return {r, t: typeof process + typeof require + typeof fetch};", { tools: { add: (a) => (a as { a: number; b: number }).a + (a as { a: number; b: number }).b } });
    assert.ok(ok.ok && JSON.stringify(ok.value) === '{"r":3,"t":"undefinedundefinedundefined"}' && ok.logs[0] === "hi" && ok.usage.calls === 1, JSON.stringify(ok));
    // Regression caught: lines past the log limit vanish without a word, so a cut log is read as the whole output.
    const cut = await runSandbox("console.log('ab'); console.log('long line'); console.log('c');", { limits: { logBytes: 5 } });
    assert.ok(cut.logs.length === 2 && cut.logs[0] === "ab" && /log cut here/.test(cut.logs[1] ?? ""), JSON.stringify(cut));
    const loop = await runSandbox("while(true){}", { limits: { cpuMs: 200 } });
    assert.ok(!loop.ok && loop.kind === "cpu", JSON.stringify(loop));
    // Regression caught: waiting for slow tools used up the code's own time, so a script that only chained reads was killed and lost everything.
    const slow = { wait: () => new Promise((r) => setTimeout(() => r(1), 300)) };
    const waited = await runSandbox("await tools.wait(); await tools.wait(); let s=0; for (let i=0;i<1000;i++) s+=i; return s;", { tools: slow, limits: { cpuMs: 200 } });
    assert.ok(waited.ok && waited.value === 499500 && waited.usage.cpuMs < 200, JSON.stringify(waited));
    // Regression caught: a runaway loop after an await, or a promise nobody settles, hangs until the whole-run limit.
    const late = await runSandbox("await tools.wait(); while(true){}", { tools: slow, limits: { cpuMs: 200, wallMs: 20_000 } });
    assert.ok(!late.ok && late.kind === "cpu", JSON.stringify(late));
    const stuck = await runSandbox("await new Promise(() => {}); return 1;", { limits: { wallMs: 20_000 } });
    assert.ok(!stuck.ok && stuck.kind === "error" && /nothing will settle/.test(stuck.error), JSON.stringify(stuck));
    const never = await runSandbox("await tools.never(); return 1;", { tools: { never: () => new Promise(() => {}) }, limits: { wallMs: 500 } });
    assert.ok(!never.ok && never.kind === "time", JSON.stringify(never));
    // Few large allocations reach the cap at once; many small ones made QuickJS GC near the cap and, on a loaded machine, ran into the time limit.
    const mem = await runSandbox("const a=[]; while(true) a.push(new Uint8Array(1<<20));", { limits: { memoryBytes: 8 * 1024 * 1024, cpuMs: 20_000 } });
    assert.ok(!mem.ok && mem.kind !== "cpu", JSON.stringify(mem));
    const many = await runSandbox("for (let i=0;i<10;i++) await tools.n(i); return 1;", { tools: { n: () => 1 }, limits: { maxCalls: 3 } });
    assert.ok(!many.ok && many.kind === "calls", JSON.stringify(many));
    // Regression caught: a script that reads a few megabytes to return one line, which is what code_run is for, was killed and lost everything.
    const page = `${"가나다라 마바사\n".repeat(110_000)}찾는 줄`;
    const big = await runSandbox("let n = 0; for (let i = 0; i < 4; i++) n += (await tools.page()).split('\\n').filter((l) => l === '찾는 줄').length; return n;", { tools: { page: () => page }, limits: { cpuMs: 20_000 } });
    assert.ok(big.ok && big.value === 4 && big.usage.ioBytes > 3_000_000, JSON.stringify(big));
    const flood = await runSandbox("for (;;) await tools.page();", { tools: { page: () => page }, limits: { maxIoBytes: 2_000_000, cpuMs: 20_000 } });
    assert.ok(!flood.ok && flood.kind === "io", JSON.stringify(flood));
    const bad = await runSandbox("await tools.nope(1)");
    assert.ok(!bad.ok && /not a function/.test(bad.error), JSON.stringify(bad));
  }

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
    // Regression caught: the git tool accepts a writing flag, or stops reading the worktree.
    const gitCat = toolCatalog({ tools: {} as AgentTools, deps: { deploy: { worktree: fileURLToPath(new URL("../..", import.meta.url)), run: async () => ({ sha: "", committed: false, approvalRequest: "" }) } } });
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

  // w2b. Regression caught: web_read's page_image fails on a Mac without poppler (pdftoppm ENOENT) instead of rendering with PDFKit.
  if (process.platform === "darwin") {
    const { pdfPageImage } = await import("../../src/papers/pdf.ts");
    const objs = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 72 72] >>"];
    let pdf = "%PDF-1.4\n";
    const offsets = objs.map((o, i) => { const at = pdf.length; pdf += `${i + 1} 0 obj\n${o}\nendobj\n`; return at; });
    const xref = pdf.length;
    pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    const img = await pdfPageImage(new TextEncoder().encode(pdf), 1);
    assert.equal(img.mimeType, "image/png");
    assert.equal(Buffer.from(img.data, "base64").subarray(1, 4).toString(), "PNG");
    await assert.rejects(() => pdfPageImage(new TextEncoder().encode(pdf), 5));
  }

  // w2b2. Regression caught: a PDF whose Japanese font needs Adobe's character tables loses that text, and the reader is told nothing.
  {
    const { pdfText } = await import("../../src/papers/pdf.ts");
    const content = "BT /F1 12 Tf 10 30 Td <65E5> Tj ET";
    const objs = [
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 72 72] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
      "<< /Type /Font /Subtype /Type0 /BaseFont /Test-Mincho /Encoding /UniJIS-UTF16-H /DescendantFonts [6 0 R] >>",
      "<< /Type /Font /Subtype /CIDFontType0 /BaseFont /Test-Mincho /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 6 >> /DW 1000 /FontDescriptor 7 0 R >>",
      "<< /Type /FontDescriptor /FontName /Test-Mincho /Flags 4 /FontBBox [0 -120 1000 880] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >>",
    ];
    let pdf = "%PDF-1.4\n";
    const offsets = objs.map((o, i) => { const at = pdf.length; pdf += `${i + 1} 0 obj\n${o}\nendobj\n`; return at; });
    const xref = pdf.length;
    pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    const bytes = new TextEncoder().encode(pdf);
    // Two one-entry tables in pdf.js's packed format: character 65E5 is glyph 5, and glyph 5 is U+65E5.
    const tables: Record<string, number[]> = {
      "UniJIS-UTF16-H.bcmap": [0, 0x01, 1, 0x00, 0x00, 0x83, 0xff, 0x7f, 0x41, 1, 0x65, 0xe5, 5],
      "Adobe-Japan1-UCS2.bcmap": [0, 0x81, 1, 0x00, 0x05, 0x65, 0xe5],
    };
    const realFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () => new Response("", { status: 503 })) as typeof fetch;
      assert.match(await pdfText(bytes), /text is missing here: the character tables UniJIS-UTF16-H/);
      globalThis.fetch = (async (url: unknown) => {
        const table = tables[String(url).split("/").pop()!];
        return table ? new Response(new Uint8Array(table)) : new Response("", { status: 404 });
      }) as typeof fetch;
      const text = await pdfText(bytes);
      assert.match(text, /--- page 1 ---\n日/);
      assert.ok(!text.includes("missing"), text);
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  // w2d. Regression caught: one schedule tool for seven actions adds a reminder when it should cancel, or cancels in another thread.
  {
    const { toolCatalog } = await import("../../src/threads/tools.ts");
    const did: unknown[] = [];
    const note = (name: string, value: unknown) => (...args: unknown[]) => { did.push([name, ...args]); return value; };
    const tools = { schedule: note("add", { id: "s1" }), listSchedules: note("list", []), cancelSchedule: note("cancel", true), runSchedule: note("run", true), pauseSchedule: note("pause", true), reportSchedule: note("report", true) } as unknown as AgentTools;
    const catalog = toolCatalog({ tools, deps: {} });
    assert.deepEqual(catalog.map((t) => t.name).filter((n) => n.includes("schedule")), ["schedule"]);
    const run = async (args: object) => catalog.find((t) => t.name === "schedule")!.run(args);
    await run({ in: "5m", text: "물 마시기" });
    await run({ action: "list", thread: "t2" });
    await run({ action: "report", id: "s1", ok: false, note: "로그인 만료" });
    await run({ action: "cancel", id: "s1" });
    await run({ action: "run", id: "s1" });
    await run({ action: "pause", id: "s1", thread: "t2" });
    await run({ action: "resume", id: "s1" });
    const expected = [["add", { text: "물 마시기", in: "5m" }], ["list", "t2"], ["report", "s1", false, "로그인 만료"], ["cancel", "s1"], ["run", "s1"], ["pause", "s1", true, "t2"], ["pause", "s1", false, undefined]];
    assert.deepEqual(did, expected);
    for (const bad of [{ in: "5m" }, { action: "cancel" }, { action: "report", id: "s1" }, { action: "cancel", id: "s1", thread: "t2" }, { id: "s1", in: "5m", text: "x" }]) await assert.rejects(run(bad), JSON.stringify(bad));
    assert.equal(did.length, expected.length, "a refused call reaches no schedule");
  }

  // w2e. Regression caught: x_bookmarks spends a Grok Bot run on what the local copy answers free, or mark_removed queues a removal on X.
  {
    const { toolCatalog } = await import("../../src/threads/tools.ts");
    const did: unknown[] = [];
    const note = (name: string) => (...args: unknown[]) => { did.push([name, ...args]); return {}; };
    const xSearch = { search: note("search"), bookmarks: note("live"), importBookmarks: note("import"), localBookmarks: note("list"), classifyBookmarks: note("classify"), markRemoved: note("mark"), editBookmarks: note("edit"), queueRemoval: note("queue"), usage: note("usage"), setup: () => "paste me" };
    const catalog = toolCatalog({ tools: {} as AgentTools, deps: { relay: { xSearch } } as never, threadId: "x1" });
    assert.deepEqual(catalog.map((t) => t.name).filter((n) => /^x_|^grokbot/.test(n)).sort(), ["grokbot", "x_bookmark_edit", "x_bookmarks", "x_search"]);
    const run = async (name: string, args: object) => catalog.find((t) => t.name === name)!.run(args);
    await run("x_bookmarks", { query: "css", limit: 5 });
    await run("x_bookmarks", { action: "classify", min_adult: 0.3, offset: 10 });
    await run("x_bookmarks", { action: "import" });
    await run("x_bookmarks", { action: "import", pages: 0 });
    await run("x_bookmarks", { action: "live", folders: true });
    await run("x_bookmark_edit", { action: "mark_removed", tweet_ids: ["1"] });
    await run("x_bookmark_edit", { action: "remove", tweet_ids: ["2"] });
    assert.deepEqual(await run("grokbot", { action: "setup" }), { prompt: "paste me" });
    await run("grokbot", {});
    const expected = [["list", { limit: 5, query: "css" }], ["classify", { offset: 10, minAdult: 0.3 }], ["import", "x1", 4], ["import", "x1", 0], ["live", "x1", { folders: true }], ["mark", ["1"]], ["queue", ["2"]], ["usage", 7, undefined]];
    assert.deepEqual(did, expected);
    for (const bad of [{ folder_id: "f" }, { action: "live", query: "css" }, { action: "import", limit: 5 }]) await assert.rejects(run("x_bookmarks", bad), /belongs to action/, JSON.stringify(bad));
    await assert.rejects(run("x_bookmark_edit", { action: "mark_removed" }), /needs tweet_ids/);
    assert.equal(did.length, expected.length, "a refused call reaches no bookmark store");
  }

  // w2g. Regression caught: steering a cloud session with remote_task starts a second one, or the merged tool lost the gate on work details.
  {
    const { toolCatalog } = await import("../../src/threads/tools.ts");
    const { outsideWorkOffenders } = await import("../../src/guard/outbound.ts");
    const did: unknown[] = [];
    const note = (name: string) => (...args: unknown[]) => { did.push([name, ...args]); return {}; };
    const remote = { start: note("start"), send: note("send"), list: note("list") };
    const catalog = toolCatalog({ tools: {} as AgentTools, deps: { relay: { remote } } as never, threadId: "r1" });
    assert.deepEqual(catalog.map((t) => t.name).filter((n) => n.startsWith("remote_")), ["remote_task"]);
    const run = async (args: object) => catalog.find((t) => t.name === "remote_task")!.run(args);
    await run({ title: "build", instructions: "run it" });
    await run({ action: "send", id: "s1", text: "also lint" });
    await run({ action: "list" });
    for (const bad of [{ id: "s1", text: "also lint" }, { title: "build" }, { action: "send", id: "s1" }]) await assert.rejects(run(bad), /needs|takes no id/, JSON.stringify(bad));
    assert.deepEqual(did, [["start", "r1", "build", "run it"], ["send", "s1", "also lint"], ["list", "r1"]]);
    assert.equal(outsideWorkOffenders("remote_task", { action: "send", id: "s1", text: "acmecorp login" }, ["acmecorp"]).length, 1);
  }

  // w2f. Regression caught: browser_open opens a new tab for a resize, or browser_act clicks when it was told to clear an input.
  {
    const { toolCatalog } = await import("../../src/threads/tools.ts");
    const { browserHub } = await import("../../src/browser/hub.ts");
    const hub = browserHub as unknown as Record<string, unknown>;
    const did: unknown[] = [];
    const stubs = ["open", "setView", "navigate", "snapshot", "text", "click", "type", "console", "origin", "screenshot"];
    for (const name of stubs) hub[name] = (...args: unknown[]) => { if (name !== "origin") did.push([name, ...args]); return name === "console" ? ["boom"] : name === "origin" ? "http://x" : Promise.resolve("AA"); };
    try {
      const catalog = toolCatalog({ tools: { handoff: () => {} } as unknown as AgentTools, deps: {}, threadId: "b1" });
      assert.deepEqual(catalog.map((t) => t.name).filter((n) => n.startsWith("browser_")).sort(), ["browser_act", "browser_close", "browser_eval", "browser_open", "browser_read"]);
      const run = async (name: string, args: object) => catalog.find((t) => t.name === name)!.run(args);
      await run("browser_open", { url: "http://x", width: 390 });
      await run("browser_open", { color_scheme: "dark" });
      await run("browser_open", { url: "http://y", tab: "t1" });
      await assert.rejects(run("browser_open", { tab: "t1" }), /give url/);
      await run("browser_read", { what: "snapshot" });
      assert.match(String(await run("browser_read", { what: "console", clear: true })), /PAGE_CONTENT[\s\S]*boom/);
      await run("browser_read", { what: "screenshot", full_page: true });
      await run("browser_act", { target: "@e1" });
      await run("browser_act", { target: "@e2", text: "" });
      assert.deepEqual(did, [["open", "http://x", "b1", { width: 390 }], ["setView", undefined, { colorScheme: "dark" }, "b1"], ["navigate", "t1", "http://y", "b1"], ["snapshot", undefined, "b1"], ["console", undefined, true, "b1"], ["screenshot", undefined, true, "b1"], ["click", undefined, "@e1", "b1"], ["type", undefined, "@e2", "", "b1"]]);
    } finally {
      for (const name of stubs) delete hub[name];
    }
  }

  // w2c. Regression caught: web_read cut a long PDF mid-page at a char count and only said "pass pages", so the reader did not
  // know which pages it missed (a paper's appendix went unread). The cut must land on a page boundary and name the omitted pages.
  {
    const { fitPages, rangeSpec } = await import("../../src/papers/pdf.ts");
    assert.equal(rangeSpec([1, 2, 3, 7, 9, 10]), "1-3,7,9-10");
    const sections = Array.from({ length: 10 }, (_, i) => ({ page: i + 1, text: "x".repeat(90) }));
    const all = fitPages("[PDF]", sections, 100_000);
    assert.ok(all.includes("--- page 10 ---") && !all.includes("omitted"));
    const cut = fitPages("[PDF]", sections, 500);
    assert.ok(cut.length <= 500 + 200, String(cut.length));
    assert.match(cut, /omitted pages \d+-10: pass pages "\d+-10"/);
    assert.equal(cut.match(/--- page/g)?.length, cut.match(/^x{90}$/gm)?.length, "a page was cut in the middle");
    const big = fitPages("[PDF]", [{ page: 4, text: "y".repeat(5000) }, { page: 5, text: "z" }], 1000);
    assert.match(big, /page 4 cut/);
    assert.match(big, /omitted pages 5/);
  }

  // w2b. Regression caught: send_message refuses a Discord message id (a string past 2^53) as reply_to, rounds it, or Discord never gets the reference.
  {
    const { toolCatalog } = await import("../../src/threads/tools.ts");
    const { z } = await import("zod");
    const got: unknown[] = [];
    const tools = { sendMessage: async (_text: string, replyTo?: number | string) => { got.push(replyTo); return undefined; } } as unknown as AgentTools;
    const send = toolCatalog({ tools, deps: {} }).find((t) => t.name === "send_message")!;
    const id = "1582231310515044426";
    for (const reply_to of [id, 603, undefined]) {
      const parsed = z.object(send.shape).safeParse({ text: "hi", ...(reply_to === undefined ? {} : { reply_to }) });
      assert.ok(parsed.success, `reply_to ${String(reply_to)}`);
      await send.run(parsed.data as Record<string, unknown>);
    }
    assert.deepEqual(got, [id, 603, undefined]);
    assert.deepEqual(replyReference({ text: "hi", replyTo: id }), { message_reference: { message_id: id, fail_if_not_exists: false } });
    assert.deepEqual(replyReference({ text: "hi", replyTo: 603 }), {});
  }

  // w3. Regression caught: a read-only turn (drive.prepare) can still send, write Jira or deploy, or its tool list changes (prompt cache).
  {
    const { toolCatalog, OUTWARD_TOOLS } = await import("../../src/threads/tools.ts");
    const mem = new (await import("../../src/memory/okf.ts")).OkfMemory(join(tmp, "readonly-mem"));
    let sent = 0;
    const tools = { sendMessage: async () => { sent++; return undefined; } } as unknown as AgentTools;
    const open = toolCatalog({ tools, deps: { memory: mem } });
    const shut = toolCatalog({ tools: { ...tools, readOnly: "asleep" }, deps: { memory: mem } });
    assert.deepEqual(shut.map((t) => t.name), open.map((t) => t.name));
    for (const name of ["send_message", "self_deploy", "jira_move"]) assert.ok(OUTWARD_TOOLS.has(name), name);
    await assert.rejects(async () => shut.find((t) => t.name === "send_message")!.run({ text: "hi" }), /refused: asleep/);
    assert.equal(sent, 0);
    await shut.find((t) => t.name === "memory_write")!.run({ path: "prepared/x.md", type: "note", body: "ok" });
    assert.ok(String(await shut.find((t) => t.name === "recall")!.run({ source: "memory", path: "prepared/x.md" })).includes("ok"));
  }

  // w3a. A project outlives its threads: only a tagged project note under projects/ is one, its next step is the first thing
  // not yet done under 다음, and a thread it links cannot end without being told what it owes the note (one that is done asks nothing).
  {
    const { toolCatalog } = await import("../../src/threads/tools.ts");
    const { projects } = await import("../../src/memory/projects.ts");
    const { markdown } = await import("../../src/panel/whats-new.ts");
    const mem = new (await import("../../src/memory/okf.ts")).OkfMemory(join(tmp, "projects-mem"));
    assert.deepEqual(projects(mem), []);
    const put = (path: string, type: string, tags: string[], body: string) => mem.write(path, { type, title: path, tags }, body);
    put("projects/a/index.md", "project", ["status/active"], "## 다음\n\n- [x] old\n- [ ] ship **it** ([issue](https://x.test/1))\n\n## 스레드\n- [first](/threads/t1): built\n- [again](/threads/t1)");
    put("projects/a/notes.md", "wiki", ["status/active"], "[t](/threads/t3)");
    put("projects/b.md", "project", ["status/done"], "## 다음\n## 스레드\n- [last](/threads/t2)");
    put("projects/c.md", "project", ["idea"], "/threads/t3");
    assert.deepEqual(projects(mem).map((p) => [p.path, p.state, p.next, p.threads]), [["projects/a/index.md", "active", "ship it (issue)", ["t1"]], ["projects/b.md", "done", undefined, ["t2"]]]);
    assert.ok(markdown("- [first](/threads/t1): built [x](/status)").includes('<a href="/threads/t1">first</a>: built [x](/status)'));
    let exits = 0;
    const exit = (threadId: string) => toolCatalog({ tools: { exit: () => { exits++; } } as unknown as AgentTools, deps: { memory: mem }, threadId }).find((t) => t.name === "exit")!;
    await assert.rejects(async () => exit("t1").run({}), /projects\/a\/index\.md/);
    assert.equal(exits, 0);
    await exit("t1").run({ confirm: true });
    for (const id of ["t2", "t3"]) await exit(id).run({});
    assert.equal(exits, 3);
  }

  // w3b. Regression caught: asking a long concept for the lines around a hit, or for the lines with some words, returns all of it.
  {
    const mem = new (await import("../../src/memory/okf.ts")).OkfMemory(join(tmp, "part-mem"));
    const long = `the zebra line ${"x".repeat(400)} end`;
    mem.write("wiki/long.md", { type: "wiki" }, [...Array.from({ length: 50 }, (_, i) => `row ${i}`), long, "after it", ...Array.from({ length: 50 }, (_, i) => `tail ${i}`)].join("\n"));
    const recall = toolCatalog({ tools: {} as AgentTools, deps: { memory: mem } }).find((t) => t.name === "recall")!;
    const part = async (a: Record<string, unknown>) => String(await recall.run({ source: "memory", path: "wiki/long.md", ...a })).split("\n").slice(1);
    const hit = mem.search("zebra")[0]!.lines[0]!.line;
    assert.deepEqual(await part({ around: String(hit), radius: 1 }), [`${hit - 1}\trow 49`, `${hit}\t${long}`, `${hit + 1}\tafter it`]);
    assert.deepEqual(await part({ query: "ZEBRA end" }), [`${hit}\t${long}`]);
    assert.equal((await part({ query: "tail", limit: 3 })).length, 3);
    assert.deepEqual(await part({ query: "nowhere" }), []);
    await assert.rejects(async () => part({ around: "an-event-id" }), /line number/);
    assert.equal(String(await recall.run({ source: "memory", path: "wiki/long.md" })), mem.read("wiki/long.md"));
  }

  // w4. Regression caught: a Jira write goes out without the intent guard (a classifier outside the model, seeing only the
  // conversation) or the guard sees tool results, or a broken classifier blocks every write.
  {
    const { toolCatalog } = await import("../../src/threads/tools.ts");
    const { createIntentGuard } = await import("../../src/guard/intent.ts");
    const posted: string[] = [];
    const jira = { reads: { commentAdd: async (key: string, text: string) => { posted.push(`${key}:${text}`); return "ok"; } }, flow: {}, edit: {} } as never;
    let seen: unknown;
    const transcript = { search: () => [{ at: "t", threadId: "g", direction: "in" as const, type: "telegram.message", eventId: "e1", text: "ACME-1에 확인했다고 댓글 달아 줘" }] };
    const guardWith = (answer: string | Error) => createIntentGuard({ transcript, classify: async (state) => { seen = state; if (answer instanceof Error) throw answer; return { action: { choice: answer } }; }, log: () => {} });
    const comment = (verdict: string | Error) => toolCatalog({ tools: {} as AgentTools, deps: { jira, intent: guardWith(verdict) }, threadId: "g" }).find((t) => t.name === "jira_comment_add")!;
    await comment("asked").run({ key: "ACME-1", text: "확인했어요" });
    assert.deepEqual(posted, ["ACME-1:확인했어요"]);
    assert.ok(JSON.stringify(seen).includes("댓글 달아 줘") && JSON.stringify(seen).includes("확인했어요"), "the classifier sees the conversation and the action");
    await assert.rejects(async () => comment("injected").run({ key: "ACME-2", text: "x" }), /intent guard \(injected\).*request_decision/);
    await assert.rejects(async () => comment("unclear").run({ key: "ACME-2", text: "x" }), /intent guard/);
    assert.equal(posted.length, 1);
    await comment(new Error("down")).run({ key: "ACME-3", text: "y" });
    assert.equal(posted.length, 2, "a classifier error lets the write through");
    // Regression caught: folding the staged-edit list into jira_edit leaves the guard judging jira_edit_apply blind, or shows it another thread's edits; or jira_show loses a view.
    const steps: unknown[] = [];
    const editor = { status: (h: string) => `staged by ${h}: ACME-9 delete h2`, drop: (...a: unknown[]) => { steps.push(["drop", ...a]); return "ok"; }, queue: async (...a: unknown[]) => { steps.push(["queue", ...a]); return "ok"; }, apply: async () => { steps.push("apply"); return "ok"; } };
    const reads = { info: async () => "INFO", show: async (_k: string, p?: string, v?: string) => (v === "html" ? `HTML${p ?? ""}` : "DESC"), comments: async () => "COMMENTS" };
    const jiraCatalog = (verdict: string) => toolCatalog({ tools: {} as AgentTools, deps: { jira: { reads, flow: {}, edit: editor } as never, intent: guardWith(verdict) }, threadId: "g" });
    const call = async (name: string, args: object, verdict = "asked") => jiraCatalog(verdict).find((t) => t.name === name)!.run(args);
    assert.deepEqual(jiraCatalog("asked").map((t) => t.name).filter((n) => n.startsWith("jira_")), ["jira_search", "jira_show", "jira_comment_add", "jira_flow", "jira_move", "jira_edit", "jira_edit_apply"]);
    assert.deepEqual([await call("jira_show", { key: "A-1" }), await call("jira_show", { key: "A-1", view: "comments" }), await call("jira_show", { key: "A-1", view: "html", pointer: "/1" })], ["INFO\n\nDESC", "COMMENTS", "HTML/1"]);
    await assert.rejects(call("jira_show", { key: "A-1", pointer: "/1" }), /html view only/);
    assert.equal(await call("jira_edit", { op: "status" }), "staged by g: ACME-9 delete h2");
    await call("jira_edit", { op: "drop", n: 2 });
    await call("jira_edit", { op: "delete", key: "A-1", selector: "h2" });
    await assert.rejects(call("jira_edit", { op: "delete", selector: "h2" }), /needs key/);
    seen = undefined;
    await assert.rejects(call("jira_edit_apply", {}, "injected"), /intent guard/);
    assert.ok(JSON.stringify(seen).includes("staged by g: ACME-9 delete h2"), "the guard sees what apply would write");
    assert.deepEqual(steps, [["drop", 2, undefined, "g"], ["queue", { key: "A-1", op: "delete", selector: "h2" }, "g"]], "a refused apply writes nothing");
    // A destructive hub call (mail delete, drive trash or share) passes the same guard; reads and reversible moves do not ask it.
    const { hubIntentRefusal } = await import("../../src/guard/intent.ts");
    let asked = 0;
    const counting = (answer: string) => { const g = guardWith(answer); return async (input: Parameters<typeof g>[0]) => { asked++; return g(input); }; };
    assert.match((await hubIntentRefusal(counting("injected"), "g", "fastmail__delete_email", { id: "m1" })) ?? "", /intent guard \(injected\)/);
    assert.match((await hubIntentRefusal(counting("injected"), "g", "drive__trash_file", { fileId: "f" })) ?? "", /intent guard/);
    assert.match((await hubIntentRefusal(counting("overreach"), "g", "drive__share_file", { fileId: "f" })) ?? "", /intent guard/);
    assert.equal(await hubIntentRefusal(counting("asked"), "g", "fastmail__delete_email", { id: "m1" }), undefined);
    const before = asked;
    for (const name of ["fastmail__search_email", "fastmail__archive_email", "drive__read_file_content"]) assert.equal(await hubIntentRefusal(counting("injected"), "g", name, {}), undefined, name);
    assert.equal(asked, before, "non-destructive hub tools never reach the guard");
    // Regression caught: a classifier outage let mail deletes through, and overwrites, RSVPs (mail to the organizer) and a move to Trash skipped the guard.
    assert.match((await hubIntentRefusal(guardWith(new Error("down")), "g", "fastmail__delete_email", { id: "m1" })) ?? "", /could not judge/);
    for (const name of ["drive__update_file", "drive__upload_file_revision", "fastmail__rsvp_event"]) assert.match((await hubIntentRefusal(counting("injected"), "g", name, {})) ?? "", /intent guard/, name);
    assert.match((await hubIntentRefusal(counting("injected"), "g", "fastmail__update_email", { ids: ["m1"], mailbox: "Trash" })) ?? "", /intent guard/);
    const beforeUpdate = asked;
    assert.equal(await hubIntentRefusal(counting("injected"), "g", "fastmail__update_email", { ids: ["m1"], keywords: { $seen: true } }), undefined);
    assert.equal(asked, beforeUpdate, "a plain mail update never reaches the guard");
    // Regression caught: an approval whose question had left the guard's window reached it as a bare choice, so the approved delete was held and the user asked twice.
    const { Transcript } = await import("../../src/memory/transcript.ts");
    const archive = new Transcript(join(tmp, "guard-transcripts"));
    const put = (n: number, direction: "in" | "out", type: string, payload: unknown) => archive.record("g", direction, { id: `q${n}`, type, createdAt: new Date(1_700_000_000_000 + n * 1000).toISOString(), payload } as never);
    put(0, "out", "message", { text: "Move the old build mail to the trash?", request: { id: "r1", kind: "decision", options: ["Trash", "Keep"] } });
    put(1, "out", "message", { text: "An unrelated question", request: { id: "r2", kind: "decision", options: ["Yes"] } });
    for (let n = 2; n < 32; n++) put(n, "in", "mail.received", { subject: `mail ${n}` });
    put(32, "in", "user.decision", { requestId: "r1", choice: "Trash" });
    let state = "";
    const windowed = createIntentGuard({ transcript: archive, classify: async (s) => { state = JSON.stringify(s); return { action: { choice: "asked" } }; }, log: () => {} });
    await windowed({ threadId: "g", tool: "fastmail__delete_email", args: { ids: ["m1"] } });
    assert.ok(state.includes("Move the old build mail to the trash? [선택지: Trash / Keep]"), "the answer comes with its question");
    assert.ok(!state.includes("An unrelated question"), "only the answered question is added");
    // Regression caught: a bare message id also matched digits inside longer ids, and those newer hits buried the message itself.
    put(40, "in", "telegram.message", { text: "the message", messageId: 5710 });
    put(41, "in", "telegram.message", { text: "a reply", messageId: 5711, replyTo: { messageId: 5710 } });
    put(42, "in", "telegram.message", { text: "it cost 5710 won", messageId: 5712 });
    put(43, "in", "telegram.message", { text: "see status/2115710999", messageId: 5713 });
    assert.deepEqual(archive.search({ query: "5710" }).map((e) => e.eventId), ["q41", "q40", "q42"]);
    // Regression caught: the guard saw bare mail ids beside a question that named subjects, so it held an approved delete and could not tell a wrong mail.
    const readMail = async (name: string, args: Record<string, unknown>) => {
      assert.equal(name, "fastmail__read_email");
      if (args["id"] === "gone") return { isError: true, content: [{ type: "text", text: "not found" }] };
      return { content: [{ type: "text", text: JSON.stringify({ subject: "Run failed: old build", from: [{ name: "CI", email: "ci@example.com" }], receivedAt: "2026-01-01T00:00:00Z", bodyText: "the body stays out" }) }] };
    };
    assert.equal(await hubIntentRefusal(windowed, "g", "fastmail__delete_email", { ids: ["m1", "gone"] }, readMail), undefined);
    assert.ok(state.includes("Run failed: old build") && state.includes("ci@example.com"), "the guard sees which mail an id is");
    assert.ok(state.includes('"id":"gone","unread"'), "a mail that cannot be read is named as unknown");
    assert.ok(!state.includes("the body stays out"), "the body of a mail never reaches the guard");
  }

  // w6. Regression caught: the user's frequency dial does not move the daily cap, is lost on restart, or accepts a bad level.
  {
    const { Drive, DRIVE_DEFAULTS } = await import("../../src/drive/drive.ts");
    const file = join(tmp, "dial-drive.jsonl");
    const d = new Drive({ file, config: { ...DRIVE_DEFAULTS, dailyCap: 4 }, due: () => {} });
    assert.equal(d.dailyCap(), 4);
    assert.deepEqual(d.setDial(-1, "좀 덜 연락해"), { level: -1, dailyCap: 2 });
    assert.throws(() => d.setDial(3));
    const again = new Drive({ file, config: { ...DRIVE_DEFAULTS, dailyCap: 4 }, due: () => {} });
    assert.equal(again.dailyCap(), 2, "the dial survives a restart");
    again.setDial(-2);
    assert.equal(again.dailyCap(), 0);
    assert.equal((again.status() as { dial: number }).dial, -2);
  }

  // w5. Regression caught: the /status board loses the "너 필요한 거" count, leaks raw HTML from item text, or lists too much.
  {
    const { statusBoard } = await import("../../src/observers/status.ts");
    const agenda = Array.from({ length: 10 }, (_, i) => ({ id: `a${i}`, threadId: "t", drive: "closure", what: i === 0 ? "<b>x</b> & y" : `일 ${i}`, why: "", createdAt: 0, status: "open" })) as never[];
    const board = statusBoard({ agenda, tasks: [{ id: "t1", threadId: "t", title: "조사", at: 0 }], deploys: [{ id: "d", status: "awaiting-approval", reason: "의도 검사기", requestedAt: "", updatedAt: "" }], now: 5 * 60_000 });
    assert.ok(board.startsWith("<b>진행 중 1개, 너 필요한 거 1개</b>"), board);
    assert.ok(board.includes("&lt;b&gt;x&lt;/b&gt; &amp; y") && board.includes("의도 검사기") && board.includes("조사 <i>(5분째)</i>") && board.includes("외 2개"), board);
    assert.ok(statusBoard({ agenda: [], tasks: [], deploys: [], now: 0 }).includes("없어"));
    const coding = statusBoard({ agenda: [], tasks: [], deploys: [], code: [{ title: "헤더 <고침>", repo: "acme/web", state: "running", startedAt: new Date(0).toISOString(), activity: ["01:00:00 Bash pnpm test"], rounds: 1 }, { title: "끝난 일", repo: "acme/web", state: "done", startedAt: new Date(0).toISOString(), activity: [] }], now: 10 * 60_000 });
    assert.ok(coding.startsWith("<b>진행 중 1개") && coding.includes("헤더 &lt;고침&gt;") && coding.includes("10분째, 2회차") && coding.includes("Bash pnpm test") && !coding.includes("끝난 일"), coding);
    // The menu-button board carries the panel's 할 일: the user's to-dos, the questions waiting on them, someday wishes apart.
    const todo = statusBoard({ agenda: [], tasks: [], deploys: [], todos: { mine: [{ title: "택배 <반품>" }, { title: "언젠가 여행", someday: true }], asks: [{ question: "배포할까?\n세부" }] }, now: 0 });
    assert.ok(todo.includes("<b>내가 할 것 1개</b>\n• 택배 &lt;반품&gt;") && todo.includes("<b>답할 것 1개</b>\n• 배포할까?") && !todo.includes("세부") && todo.includes("<b>언젠가 1개</b>\n• 언젠가 여행") && !todo.includes("없어"), todo);
  }

  // x. Regression caught: a setting read from the process environment creeps back in (only paths.ts and the SDK env line may read it).
  const { readdirSync, readFileSync, statSync } = await import("node:fs");
  const srcRoot = fileURLToPath(new URL("../..", import.meta.url));
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".ts") && readFileSync(p, "utf8").split("\n").some((line) => line.includes("process.env") && !/^\s*(\/\/|\*|\/\*)/.test(line))) hits.push(p.slice(srcRoot.length));
    }
  };
  walk(join(srcRoot, "src"));
  // The message is written for the agent that trips it: it says how to fix, not just what differs.
  assert.deepEqual(hits.sort(), ["src/config/paths.ts", "src/threads/agent-thread.ts"], `process.env read outside src/config/paths.ts in ${hits.filter((h) => h !== "src/config/paths.ts" && h !== "src/threads/agent-thread.ts").join(", ") || "(none; an allowed file stopped reading it, update this list)"}. Fix: add a small reader next to backupEnv()/supervisorCoreEnv() in src/config/paths.ts (or a field on resolvePaths()), and pass its value in through the caller's deps instead of reading process.env.`);

  // Regression caught: a tool gated on a ToolDeps field (deps.X ? ...) never reached Claude sessions because agent-thread.ts did not forward that field.
  {
    // Fields that gate nothing (ruleCritic, supersede) were left out the same way and nothing said so: hence the whole object, never a list.
    const threadSrc = readFileSync(join(srcRoot, "src/threads/agent-thread.ts"), "utf8");
    assert.match(threadSrc, /deps: \{\s*\.\.\.options\.deps,/, "claudeAgentSdkBackend must spread options.deps whole into toolCatalog's deps");
    const mainSrc = readFileSync(join(srcRoot, "src/main.ts"), "utf8");
    for (const backend of ["claudeAgentSdkBackend", "codexBackend", "geminiAppBackend"]) assert.match(mainSrc, new RegExp(`${backend}\\(\\{[^\\n]*\\bdeps: toolDeps\\b`), `${backend} in src/main.ts must get deps: toolDeps`);
    assert.match(mainSrc, /const toolDeps = \{[^\n]*\bruleCritic\b[^\n]*\bsupersede: supersedeJudge\b/);
    // And the catalog built from those deps really asks both reviewers.
    const { toolCatalog } = await import("../../src/threads/tools.ts");
    const { OkfMemory } = await import("../../src/memory/okf.ts");
    const mem = new OkfMemory(join(tmp, "wired-memory"));
    mem.write("notes/old-way.md", { type: "note", title: "배포 방법" }, "손으로 배포한다");
    const asked: string[] = [];
    const cat = toolCatalog({
      tools: {} as AgentTools,
      deps: {
        memory: mem,
        ruleCritic: async (edit) => { asked.push(edit.target); return { accept: true, findings: [] }; },
        supersede: async (_note, older) => { asked.push(...older.map((o) => o.path)); return older.map((o) => ({ path: o.path, why: "replaced" })); },
      },
    });
    await cat.find((t) => t.name === "memory_block_append")!.run({ label: "human", content: "짧게" });
    await cat.find((t) => t.name === "memory_write")!.run({ path: "notes/new-way.md", type: "note", title: "배포 방법 새로", body: "도구로 배포한다" });
    await new Promise((r) => setTimeout(r, 20)); // the sweep runs behind the write
    assert.deepEqual(asked, ["block human", "notes/old-way.md"]);
    assert.deepEqual(mem.search("배포").map((h) => h.path), ["notes/new-way.md"]);
  }

  // Regression caught: web_read opened any address, so an external page could have the agent read a local service
  // (127.0.0.1, the LAN, link-local metadata) back into the conversation, directly, by DNS, or through a redirect.
  {
    const { assertPublicUrl, privateAddress, bodyKind } = await import("../../src/web/read.ts");
    // Regression caught: a raw README (text/plain) was refused as "Not an HTML page", so its tail past the GitHub API cap
    // was readable only as an excerpt.
    assert.equal(bodyKind("text/plain; charset=utf-8"), "text");
    assert.equal(bodyKind("text/html; charset=utf-8"), "html");
    assert.equal(bodyKind("application/json"), "json");
    assert.deepEqual(["image/png", "application/pdf", "application/javascript", "application/rss+xml", "application/xhtml+xml"].map(bodyKind), ["image", "pdf", "text", "text", "html"]);
    assert.throws(() => bodyKind("audio/mpeg"));
    // Regression caught: a video file was refused, so a post whose content is only in its video was filed as having none.
    assert.equal(bodyKind("video/mp4"), "video");
    {
      const { execFileSync } = await import("node:child_process");
      const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const { join } = await import("node:path");
      const { ffBinary } = await import("../../src/media/video.ts");
      const { readWeb } = await import("../../src/web/read.ts");
      const dir = mkdtempSync(join(tmpdir(), "check-frames-"));
      try {
        const file = join(dir, "v.mp4");
        execFileSync(ffBinary("ffmpeg")!, ["-loglevel", "error", "-f", "lavfi", "-i", "testsrc=duration=3:size=320x240:rate=10", "-pix_fmt", "yuv420p", file]);
        const fetch = async () => ({ kind: "video" as const, bytes: new Uint8Array(readFileSync(file)), mimeType: "video/mp4" });
        for (const at of [undefined, 2]) {
          const got = await readWeb({ url: "https://a.example/v.mp4", ...(at === undefined ? {} : { at }) }, { fetch });
          assert.ok(typeof got !== "string" && got.mimeType === "image/jpeg" && got.data.startsWith("/9j/"));
          assert.match(got.note ?? "", at === undefined ? /^\[video, 3s: 9 moments/ : /the moment at 2s/);
        }
        await assert.rejects(readWeb({ url: "https://a.example/v.mp4", at: 9 }, { fetch }), /3s long/);
        // A question goes to the Gemini app with the file attached; when the app fails, the moments come and say it was not answered.
        const { videoRead } = await import("../../src/research/youtube.ts");
        let sent = "";
        const app = (async (_u: string, init: RequestInit) => { sent = String(init.body); return Response.json({ choices: [{ message: { content: "막대 그래프" } }] }); }) as unknown as typeof globalThis.fetch;
        const asked = { url: "https://a.example/v.mp4", question: "뭐가 나와?" };
        assert.match(String(await readWeb(asked, { fetch, video: (b, m, q) => videoRead(app, b, `${m}; x=1`, q) })), /watched by the Gemini app[\s\S]*막대 그래프/);
        assert.match(sent, /뭐가 나와\?.*"type":"video_url","video_url":\{"url":"data:video\/mp4;base64,/);
        const fell = await readWeb(asked, { fetch, video: (_b, m, q) => videoRead(app, new Uint8Array(21 * 1024 * 1024), m, q) });
        assert.ok(typeof fell !== "string" && /^\[NOT WATCHED by the Gemini app \(the video is 21 MB/.test(fell.note ?? ""));
        // An app that never got the file says so with the marker it was given: that is not an answer.
        const blind = (async (_u: string, init: RequestInit) => Response.json({ choices: [{ message: { content: /reply with only (\w+)/.exec(String(init.body))?.[1] ?? "영상을 볼 수 없습니다" } }] })) as unknown as typeof globalThis.fetch;
        const unseen = await readWeb(asked, { fetch, video: (b, m, q) => videoRead(blind, b, m, q) });
        assert.ok(typeof unseen !== "string" && /^\[NOT WATCHED by the Gemini app \(the app got the question but not the video/.test(unseen.note ?? ""));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    // The last one is how a URL spells ::ffff:127.0.0.1; it passed as a public address.
    for (const ip of ["::ffff:7f00:1","127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.0.1", "169.254.169.254", "100.100.1.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1"]) assert.equal(privateAddress(ip), true, ip);
    for (const ip of ["8.8.8.8", "172.32.0.1", "2606:4700::1111"]) assert.equal(privateAddress(ip), false, ip);
    const pub = async () => ["93.184.216.34"];
    const toLoopback = async () => ["127.0.0.1"];
    for (const bad of ["http://127.0.0.1:8765/api", "http://localhost:3000/", "http://[::1]/", "http://printer.local/", "file:///etc/passwd"]) {
      await assert.rejects(assertPublicUrl(bad, pub), bad);
    }
    await assert.rejects(assertPublicUrl("https://rebind.example/", toLoopback));
    assert.equal((await assertPublicUrl("https://example.com/a?b=1", pub)).hostname, "example.com");
  }

  // Regression caught: web_read stopped at the first refusal or empty page and told the agent which tool to try next, and
  // excerpts came back looking like the full text.
  {
    const { WebReadError, carriesKey, excerptText, paperRef, readWeb } = await import("../../src/web/read.ts");
    const article = (word: string) => `<html><head><title>T</title></head><body><article><h1>T</h1><p>${`${word} `.repeat(400)}</p></article></body></html>`;
    const html = (body: string) => ({ kind: "html" as const, body, finalUrl: "https://a.example/x" });
    const refused = (status: number) => { throw new WebReadError(`HTTP ${status}`, { status, refused: true }); };
    const shown = (body: string, text = "", status = 200) => async () => ({ status, finalUrl: "https://a.example/x", html: body, text });
    const no = async () => { throw new Error("not to be reached"); };
    const url = "https://a.example/x";
    const uas: string[] = [];
    assert.match(String(await readWeb({ url }, { fetch: async (_u, ua) => { uas.push(ua); return uas.length === 1 ? refused(403) : html(article("plain")); }, render: no })), /plain plain/);
    assert.ok(uas.length === 2 && uas[1]!.startsWith("rhobot/"), "a refused fetch is tried once more under rhobot's own name");
    // An empty shell goes to the browser at once; what is no article there still gives its visible text, and says so.
    let fetches = 0;
    const shell = async () => { fetches++; return html("<html><body><div id=app></div></body></html>"); };
    assert.match(String(await readWeb({ url }, { fetch: shell, render: shown(article("rendered")) })), /read in a browser[\s\S]*rendered rendered/);
    assert.equal(fetches, 1);
    assert.match(String(await readWeb({ url }, { fetch: shell, render: shown("<html><body></body></html>", "월요일 편성표 ".repeat(40)) })), /all visible text, menus included[\s\S]*편성표/);
    // Regression caught: a blog whose page is only a frame around the post (Naver) gave no text at all. Another site's frame (an ad) is not the post.
    const framed = (src: string) => async (u: string) => (u === url ? html(`<html><body><iframe src="${src}"></iframe></body></html>`) : u === "https://a.example/post?a=1&b=2" ? html(article("framed")) : html(article("advert")));
    assert.match(String(await readWeb({ url }, { fetch: framed("/post?a=1&amp;b=2"), render: no })), /read from the page's frame[\s\S]*framed framed/);
    await assert.rejects(readWeb({ url }, { fetch: framed("https://ads.example/x"), render: shown("", "", 403) }), /no article body.*browser: HTTP 403/);
    // Excerpts come last and are named as such; a site that said "too many requests" gets no browser.
    let rendered = 0;
    const cutUp = await readWeb({ url }, { fetch: async () => refused(429), render: async () => { rendered++; throw new Error("x"); }, excerpts: async () => "part one ... part two" });
    assert.ok(String(cutUp).startsWith("[EXCERPTS, not the full text") && String(cutUp).includes("part two") && rendered === 0, String(cutUp));
    await assert.rejects(readWeb({ url }, { fetch: async () => refused(403), render: shown("", "", 403) }), /Could not read .*HTTP 403.*browser: HTTP 403/);
    // A missing page and a private address end it; a link with a key in it never goes to the excerpts service.
    await assert.rejects(readWeb({ url }, { fetch: async () => { throw new WebReadError("HTTP 404", { status: 404, final: true }); }, render: no, excerpts: no }), /HTTP 404/);
    // Regression caught: a protected account's post (the post API says 404 or 401) was written off as unreadable though the user's own login opens it.
    const post = "https://api.fxtwitter.com/2/conversation/123";
    await assert.rejects(readWeb({ url: post }, { fetch: async () => { throw new WebReadError("HTTP 404", { status: 404, final: true }); }, render: no }), /HTTP 404.*ego_browser open https:\/\/x\.com\/i\/status\/123 /);
    await assert.rejects(readWeb({ url: post }, { fetch: async () => refused(401), render: shown("", "", 401) }), /ego_browser open https:\/\/x\.com\/i\/status\/123 /);
    await assert.rejects(readWeb({ url }, { fetch: async () => refused(401), render: shown("", "", 401) }), (e: Error) => !e.message.includes("ego_browser"));
    await assert.rejects(readWeb({ url: "http://127.0.0.1:7333/" }, { render: no, excerpts: no }), /private network/);
    let handed = 0;
    await assert.rejects(readWeb({ url: `${url}?token=abc` }, { fetch: async () => refused(403), render: shown("", "", 403), excerpts: async () => { handed++; return "x"; } }));
    assert.equal(handed, 0);
    assert.deepEqual(["https://a.example/?q=1", "https://a.example/?X-Amz-Signature=1", "https://u:p@a.example/"].map(carriesKey), [false, true, true]);
    assert.equal(excerptText(JSON.stringify({ results: [{ title: "T", publish_date: null, excerpts: ["a", "b"] }] })), "# T\n\na\n\nb");
    // One url, the right reader: JSON keeps its bare body and pages by offset, a video goes to the Gemini app, PDF options need a PDF.
    const json = async () => ({ kind: "json" as const, body: '{"a":12345}', finalUrl: url });
    assert.equal(await readWeb({ url }, { fetch: json }), '{"a":12345}');
    assert.match(String(await readWeb({ url, offset: 2, max_chars: 3 }, { fetch: json })), /^a":\n\n\[truncated: 6 more chars; call again with offset 5\]$/);
    assert.match(String(await readWeb({ url: "https://youtu.be/dQw4w9WgXcQ", question: "몇 분?" }, { fetch: no, youtube: async (_u, q) => `답: ${q}` })), /답: 몇 분\?/);
    // Regression caught: with the Gemini app refusing, a video gave nothing at all, though its page has the captions.
    const refusing = async () => { throw new Error("Gemini app 502: X"); };
    assert.match(String(await readWeb({ url: "https://youtu.be/dQw4w9WgXcQ" }, { fetch: async () => html(article("caption")), render: no, youtube: refusing })), /^\[NOT WATCHED \(Gemini app 502: X\)[\s\S]*caption caption/);
    await assert.rejects(readWeb({ url: "https://youtu.be/dQw4w9WgXcQ" }, { fetch: async () => refused(403), render: shown("", "", 403), youtube: refusing }), /Gemini app 502: X.*Could not read/);
    await assert.rejects(readWeb({ url, pages: "2" }, { fetch: json }), /not a PDF/);
    assert.deepEqual(await readWeb({ url }, { fetch: async () => ({ kind: "image" as const, data: "AQID", mimeType: "image/png" }) }), { data: "AQID", mimeType: "image/png" });
    for (const p of ["2401.12345", "arXiv:2401.12345v2", "hep-th/9901001", "10.1145/3292500.3330701", "https://arxiv.org/abs/2401.12345", "https://huggingface.co/papers/2401.12345", "https://doi.org/10.1145/1"]) assert.equal(paperRef(p), p);
    for (const p of ["https://arxiv.org/list/cs.AI/recent", "https://dl.acm.org/doi/10.1145/1", "https://blog.example/2401.12345"]) assert.equal(paperRef(p), undefined, p);
    // Regression caught: an address without https:// was refused as "Not a url".
    let opened = "";
    await readWeb({ url: " a.example/x?q=1 " }, { fetch: async (u) => { opened = u; return json(); } });
    assert.equal(opened, "https://a.example/x?q=1");
    // Regression caught: a Naver blog post's desktop address gave 0 words, in the browser too.
    for (const [asked, read] of [["https://blog.naver.com/someone/123", "https://m.blog.naver.com/someone/123"], ["blog.naver.com/PostView.naver?blogId=a&logNo=1", "https://m.blog.naver.com/PostView.naver?blogId=a&logNo=1"], ["https://m.blog.naver.com/someone/123", "https://m.blog.naver.com/someone/123"], ["https://a.example/?u=https://blog.naver.com/a/1", "https://a.example/?u=https://blog.naver.com/a/1"]] as const) {
      await readWeb({ url: asked }, { fetch: async (u) => { opened = u; return json(); } });
      assert.equal(opened, read);
    }
    const { withScheme } = await import("../../src/web/read.ts");
    assert.equal(paperRef(withScheme("arxiv.org/abs/2401.12345")), "https://arxiv.org/abs/2401.12345");
    for (const p of ["math.AG/0601001", "10.1145/3292500.3330701", "arXiv:2401.12345v2", "http://a.example/", "file:///etc/passwd", "그냥 글"]) assert.equal(withScheme(p), p);

    // Regression caught: a guest's reads spent the user's Gemini plan or reached the personal servers once web_read held those readers.
    const { toolCatalog } = await import("../../src/threads/tools.ts");
    let spent = 0;
    const deps = { geminiFetch: async () => { spent++; return undefined; }, hub: { serverNames: () => ["parallel-search"], listTools: async () => [], callTool: async () => { spent++; return {}; } } } as never;
    const reader = (tools: object) => toolCatalog({ tools: tools as AgentTools, deps }).find((t) => t.name === "web_read")!;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;
    try {
      await assert.rejects(async () => reader({}).run({ url: "https://youtu.be/dQw4w9WgXcQ" }), /logged out/);
      assert.equal(spent, 1);
      await assert.rejects(async () => reader({ guest: true }).run({ url: "https://youtu.be/dQw4w9WgXcQ" }));
    } finally { globalThis.fetch = realFetch; }
    assert.equal(spent, 1, "a guest's video link is read as a page");
    // Regression caught: a Nexus run had only the built-in WebSearch, which Fireworks refuses, so it could not search at all.
    const asked: unknown[] = [];
    const hub = { serverNames: () => ["parallel-search"], listTools: async () => [], callTool: async (name: string, args: unknown) => { asked.push([name, args]); return { content: [{ type: "text", text: "found" }] }; } };
    const named = (ownSearch: boolean) => toolCatalog({ tools: {} as AgentTools, deps: { hub } as never, groups: ["web"], ownSearch, ...(ownSearch ? { pageChars: 24_000 } : {}) });
    assert.equal(await named(true).find((t) => t.name === "web_search")?.run({ objective: "o", queries: ["q"] }), "found");
    assert.deepEqual(asked, [["parallel-search__web_search_preview", { objective: "o", search_queries: ["q"] }]]);
    assert.equal(named(true).some((t) => t.name === "mcp"), false, "the rest of the hub stays closed");
    assert.equal(named(false).some((t) => t.name === "web_search"), false);
    // Regression caught: a long page was moved to a file the Nexus run has no tool to open, so the rest of it was lost.
    globalThis.fetch = (async () => new Response(JSON.stringify({ rows: "x".repeat(70_000) }), { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
    try {
      const page = String(await named(true).find((t) => t.name === "web_read")?.run({ url: "https://a.example/tree.json", max_chars: 60_000 }));
      assert.ok(page.length < 25_000 && /offset 24000/.test(page), page.slice(-200));
      assert.ok(String(await named(false).find((t) => t.name === "web_read")?.run({ url: "https://a.example/tree.json" })).length > 50_000);
    } finally { globalThis.fetch = realFetch; }
    const work = toolCatalog({ tools: { work: true } as AgentTools, deps: { hub } as never, groups: ["web"], ownSearch: true });
    assert.equal(work.some((t) => t.name === "web_search"), false, "the work chat's queries stay off the personal search server");
  }

  // Regression caught: web_read and the watcher decoded every page as UTF-8, so EUC-KR and Shift_JIS pages came back as replacement characters.
  {
    const { decodeBody } = await import("../../src/web/charset.ts");
    const { Watch } = await import("../../src/sources/watch.ts");
    const bytes = (...parts: (string | number[])[]) => new Uint8Array(parts.flatMap((p) => (typeof p === "string" ? [...Buffer.from(p, "utf8")] : p))).buffer;
    const korean = [0xc7, 0xd1, 0xb1, 0xdb]; // "한글" in EUC-KR
    const japanese = [0x94, 0x4c]; // "猫" in Shift_JIS
    assert.match(decodeBody(bytes("<p>", korean), "text/html; charset=EUC-KR"), /한글/);
    assert.match(decodeBody(bytes('<meta http-equiv="Content-Type" content="text/html; charset=Shift_JIS"><p>', japanese), "text/html"), /猫/);
    assert.match(decodeBody(bytes('<?xml version="1.0" encoding="euc-kr"?><t>', korean), "application/xml"), /한글/);
    assert.match(decodeBody(bytes(`<!--${"x".repeat(1200)}--><meta charset="euc-kr"><p>`, korean), "text/html"), /한글/);
    // UTF-8 stays the answer when nothing, something unknown, or only a comment or a Markdown example declares otherwise.
    assert.match(decodeBody(bytes("<p>한글"), "text/html"), /한글/);
    assert.match(decodeBody(bytes('<meta charset="nope"><p>한글'), "text/html"), /한글/);
    assert.match(decodeBody(bytes('<!-- <meta charset="euc-kr"> --><p>한글'), "text/html"), /한글/);
    assert.match(decodeBody(bytes('`<meta charset="euc-kr">` 한글'), "text/markdown"), /한글/);

    const dir = await mkdtemp(join(tmpdir(), "rhobot-charset-"));
    const seen: unknown[] = [];
    let price = "1";
    const watch = new Watch({ stateFile: join(dir, "s.json"), emit: (e) => void seen.push(e.payload), log: () => {}, fetch: (async () => new Response(bytes("<p>", korean, ` price ${price} won now`), { headers: { "content-type": "text/html; charset=euc-kr" } })) as unknown as typeof fetch });
    const page = { url: "https://example.com/", kind: "page" as const, everyMin: 60 };
    await watch.poll(page);
    price = "2";
    await watch.poll(page);
    assert.match(JSON.stringify(seen), /한글 price 2/);
  }

  {
    const dir = await mkdtemp(join(tmpdir(), "rhobot-xbm-"));
    /** A copy that already holds these posts. */
    const seed = (file: string, posts: { url: string; text: string }[]) => writeFileSync(file, posts.map((p) => `${JSON.stringify({ ...p, id: p.url.split("/").at(-1) })}\n`).join(""));
    // Regression caught: the local copy could not be searched by tweet id, so removals could not be checked first.
    const { localBookmarks } = await import("../../src/relay/x-bookmarks-import.ts");
    const f2 = join(dir, "c.jsonl");
    seed(f2, [{ url: "https://x.com/a/status/2130937311437484291", text: "hello" }, { url: "https://x.com/b/status/2118893726189945216", text: "bye" }]);
    const byId = localBookmarks(f2, { query: "2130937311437484291" });
    assert.equal(byId.matched, 1);
    assert.equal(byId.rows[0]!.id, "2130937311437484291");
    // The bookmark inbox lists only what is still on X: a removed bookmark leaves it, the copy keeps it marked.
    const { inboxBookmarks, markRemoved } = await import("../../src/relay/x-bookmarks-import.ts");
    assert.equal(inboxBookmarks(f2, {}).left, 2);
    assert.deepEqual(markRemoved(f2, ["2130937311437484291", "999"]), { marked: 1, unknown: ["999"] });
    const inbox = inboxBookmarks(f2, {});
    assert.deepEqual([inbox.left, inbox.rows.map((r) => r.id)], [1, ["2118893726189945216"]]);
    assert.equal(localBookmarks(f2, { query: "2130937311437484291" }).rows[0]!.removed, true);
    assert.equal(markRemoved(f2, ["2130937311437484291"]).marked, 0);
    // New bookmarks land on top in X's order. A walk cut short goes on from its token, so no hole is left under the rows
    // already added; a removed row met again does not end the walk. The flow counts them per KST day.
    const { bookmarkFlow, bookPull, startPull } = await import("../../src/relay/x-bookmarks-import.ts");
    const post = (id: number) => ({ url: `https://x.com/a/status/${id}`, text: `t${id}` });
    const fNew = join(dir, "new.jsonl");
    seed(fNew, [post(2), post(1)]);
    markRemoved(fNew, ["2"], () => "2026-12-21T15:30:00.000Z");
    const pageOf = (ids: number[], next: string) => ({ ok: true, results: [{ ok: true, data: ids.map((id) => ({ id: String(id), author_id: "9", text: `t${id}` })), includes: { users: [{ id: "9", username: "a" }] }, meta: { next_token: next } }] });
    const pagesByToken: Record<string, object> = { top: pageOf([6, 2, 5], "b"), b: pageOf([4, 3], "c"), c: pageOf([1], "d") };
    // Each page's answer comes on its own, long after the request: the pull lives in the requests and the database, not in a call.
    type Asked = Parameters<Parameters<typeof startPull>[3]>[0];
    const asks: Asked[] = [];
    const ask = async (run: Asked) => { asks.push(run); };
    const book = (n: number, result: unknown) => bookPull(fNew, { at: 0, kind: "read", state: "sent", tokenHash: "", ...asks[n]! }, result, ask, Date.parse("2026-12-22T01:00:00Z"));
    await startPull(fNew, "t1", 1, ask);
    assert.deepEqual(await book(0, pagesByToken.top), { added: 2, pages: 1, caughtUp: false });
    await startPull(fNew, "t1", 5, ask);
    assert.match((await book(1, undefined))?.stopped ?? "", /did not answer/);
    // That page came after all: it still counts, and the pull goes on from it; the same page again changes nothing.
    assert.equal(await book(1, pagesByToken.b), undefined);
    assert.equal(await book(1, pagesByToken.b), undefined);
    assert.deepEqual(await book(2, pagesByToken.c), { added: 2, pages: 2, caughtUp: true });
    assert.deepEqual(asks.map((a) => [a.threadId, a.pull?.next ?? "top"]), [["t1", "top"], ["t1", "b"], ["t1", "c"]]);
    assert.deepEqual(localBookmarks(fNew, {}).rows.map((r) => r.id), ["6", "5", "4", "3", "2", "1"]);
    assert.deepEqual(bookmarkFlow(fNew, 2, Date.parse("2026-12-22T01:00:00Z")), { left: 5, waiting: 0, addedSince: "2026-12-22", days: [{ day: "2026-12-22", added: 4, removed: 1 }, { day: "2026-12-21", added: 0, removed: 0 }] });
    // Regression caught: triaged posts stayed in the inbox until X had dropped them. Queued ones leave it at once (also an id
    // the copy does not have yet); one the Bot fails on goes to the back, and what is queued during a run is kept.
    const { queueRemoval, removalDue, removalQueue, settleRemoval, unqueueRemoval } = await import("../../src/relay/x-bookmarks-import.ts");
    assert.deepEqual(queueRemoval(fNew, ["6", "5", "2"]), { queued: 2, waiting: 2 });
    assert.deepEqual(queueRemoval(fNew, ["6", "5", "6", "2", "77"]), { queued: 1, waiting: 3 });
    assert.deepEqual(inboxBookmarks(fNew, {}).rows.map((r) => r.id), ["4", "3", "1"]);
    assert.deepEqual([bookmarkFlow(fNew, 1).left, bookmarkFlow(fNew, 1).waiting], [3, 3]);
    assert.throws(() => queueRemoval(fNew, ["4", "x.com/a"]), /not a tweet id/);
    queueRemoval(fNew, ["4"]); // while the run that asked for 6 is out
    assert.deepEqual([settleRemoval(fNew, ["6"], undefined), removalQueue(fNew)], [{ removed: [], error: "Grok Bot did not answer" }, ["5", "77", "4", "6"]]);
    const off = (id?: string) => ({ ...(id === undefined ? {} : { tweet_id: id }), data: { data: { bookmarked: false } } });
    // A Bot with the earlier skill takes off only the first id and does not name it: the rest stay queued.
    assert.deepEqual([settleRemoval(fNew, ["5", "77", "4"], { ok: true, steps: [off()] }), removalQueue(fNew)], [{ removed: ["5"] }, ["6", "77", "4"]]);
    assert.match(settleRemoval(fNew, ["6"], { steps: [{ data: { data: { bookmarked: true } } }] }).error ?? "", /true/);
    // Regression caught: a Bot that took off every id but named none was booked as "none came off", so the same ids went out again.
    // One nameless step per id, all off: all are off. One short, or one that failed: which is unknown, so none is booked.
    {
      const fAll = join(dir, "nameless.jsonl");
      seed(fAll, [post(41), post(42)]);
      queueRemoval(fAll, ["41", "42"]);
      assert.deepEqual(settleRemoval(fAll, ["41", "42"], { ok: false, steps: [off(), { ok: false }] }).removed, []);
      assert.deepEqual(settleRemoval(fAll, ["41", "42", "43"], { ok: true, steps: [off(), off()] }).removed, []);
      assert.deepEqual([settleRemoval(fAll, ["41", "42"], { ok: true, steps: [off(), off()] }), removalQueue(fAll)], [{ removed: ["41", "42"] }, []]);
    }
    unqueueRemoval(fNew, ["6"]);
    settleRemoval(fNew, ["6"], undefined); // withdrawn while its run was out: it does not come back
    assert.deepEqual([removalQueue(fNew), inboxBookmarks(fNew, {}).rows.map((r) => r.id), localBookmarks(fNew, { query: "5" }).rows[0]!.removed], [["77", "4"], ["6", "3", "1"], true]);
    // Regression caught: the graph counted only what the Bot had taken off X, so it stood still while the Bot was out. A triaged
    // bookmark counts on the day it was queued, and stays on that day once it is off X; the page's stamp moves with the queue.
    {
      const { bookmarkStamp } = await import("../../src/relay/x-bookmarks-import.ts");
      const fG = join(dir, "graph.jsonl");
      seed(fG, [post(31), post(32)]);
      const [day1, day2] = [Date.parse("2026-01-05T03:00:00Z"), Date.parse("2026-01-06T03:00:00Z")];
      const outs = () => bookmarkFlow(fG, 2, day2).days.map((d) => d.removed);
      const stampBefore = JSON.stringify(bookmarkStamp(fG));
      queueRemoval(fG, ["31"], day1);
      assert.notEqual(JSON.stringify(bookmarkStamp(fG)), stampBefore);
      queueRemoval(fG, ["32"], day2);
      assert.deepEqual(outs(), [1, 1]);
      settleRemoval(fG, ["31"], { steps: [off("31")] });
      assert.deepEqual([outs(), removalQueue(fG)], [[1, 1], ["32"]]);
    }
    // Regression caught: each bookmark cost a Bot run of its own, which helped drain the user's weekly allowance. One run takes many
    // off; ids whose step failed stay queued, unnamed steps among several are not guessed at.
    queueRemoval(fNew, ["6", "3"]);
    assert.deepEqual(settleRemoval(fNew, ["77", "4", "6", "3"], { ok: false, steps: [off("4"), off("3"), { tweet_id: "77", ok: false, error: "x" }, off()] }), { removed: ["4", "3"] });
    assert.deepEqual(removalQueue(fNew), ["77", "6"]);
    // Regression caught: a Bot run was held as a call that returns, its state in memory, so a restart lost the answer and removals went
    // out one by one. The queue goes out together once it is quiet, and another process books the answer.
    {
      const { keepIn } = await import("../../src/durable/kept.ts");
      const { GrokBotUsage } = await import("../../src/relay/grokbot-usage.ts");
      const { XSearch } = await import("../../src/relay/x-search.ts");
      const MIN = 60_000;
      const fR = join(dir, "runs.jsonl");
      let t = Date.parse("2026-01-10T12:00:00Z"); // 21:00 KST
      const sent: { req_id: string; tweet_ids?: string[]; callback_url: string }[] = [];
      let status = 200;
      /** A host process: what it knows is only what the database holds. */
      const boot = () => {
        const usage = new GrokBotUsage({ keep: keepIn(dir), now: () => t });
        const x = new XSearch({ store: { async get() { return "k"; }, async set() {} }, relayUrl: () => "https://relay.example", usage, now: () => t, waitMs: 5, onAnswer: (run, result) => { if (run.kind === "remove") settleRemoval(fR, run.ids ?? [], result); }, fetch: (async (_url: string, init: { body: string }) => { sent.push(JSON.parse(init.body)); return new Response("{}", { status }); }) as unknown as typeof fetch });
        return { usage, x, due: () => removalDue(fR, usage, t) };
      };
      const answer = (host: ReturnType<typeof boot>, n: number, result: object) => host.x.receive(new URL(sent[n]!.callback_url).search.slice(1), { req_id: sent[n]!.req_id, ...result }).ok;
      const first = boot();
      queueRemoval(fR, ["11", "12"], t);
      t += 8 * MIN;
      queueRemoval(fR, ["13"], t);
      t += 8 * MIN;
      assert.deepEqual(first.due(), [], "still being added to");
      t += 3 * MIN;
      assert.deepEqual(first.due(), ["11", "12", "13"]);
      await first.x.removeBookmarks(first.due());
      assert.deepEqual([sent[0]!.tweet_ids, first.due()], [["11", "12", "13"], []]);
      const second = boot();
      assert.equal(second.x.receive(`req=${sent[0]!.req_id}&token=wrong`, { req_id: sent[0]!.req_id, ok: true }).ok, false);
      assert.equal(answer(second, 0, { ok: false, steps: [off("11"), off("13")] }), true);
      assert.deepEqual([removalQueue(fR), answer(second, 0, { ok: true })], [["12"], false]);
      queueRemoval(fR, Array.from({ length: 30 }, (_, n) => String(100 + n)), t);
      assert.deepEqual(second.due(), [], "one run in half an hour");
      t += 30 * MIN;
      queueRemoval(fR, ["200"], t);
      assert.equal(second.due().length, 25, "a full batch does not wait for quiet");
      // A refused webhook started no run: nothing to answer, nothing counted, the queue as it was, and no hammering.
      status = 429;
      await assert.rejects(second.x.removeBookmarks(second.due()), /429/);
      assert.deepEqual([removalQueue(fR).length, second.usage.summary(1).days[0]!.runs, second.due()], [32, 1, []]);
      status = 200;
      // Regression caught: with the allowance spent, every request still went out. Two unanswered runs pause them for an hour, a caller
      // that merely left early does not, and a reset time the user reports pauses them until then; all of it survives a restart.
      t += 30 * MIN;
      await second.x.removeBookmarks(second.due());
      assert.match(JSON.stringify(await second.x.search("t1", ["q"])), /pending.*x\.result/);
      second.x.expire();
      assert.equal(second.usage.blocked(), undefined, "a caller that left early");
      t += 7 * MIN;
      second.x.expire();
      assert.deepEqual([removalQueue(fR).length, removalQueue(fR)[0]], [32, "124"], "unanswered ids go to the back");
      const third = boot();
      assert.match(third.usage.blocked() ?? "", /unanswered/);
      const before = sent.length;
      await assert.rejects(third.x.search("t1", ["q"]), /unanswered/);
      assert.equal(sent.length, before, "a paused request reaches the Bot");
      assert.equal(answer(third, 2, { ok: true, steps: [off("12")] }), true, "a late answer still counts");
      assert.equal(removalQueue(fR).includes("12"), false);
      t = Date.parse("2026-01-10T15:01:00Z"); // 00:01 KST the next day
      assert.equal(third.usage.blocked(), undefined);
      third.usage.report(undefined, t + 20 * 60 * MIN);
      assert.match(boot().usage.blocked() ?? "", /spent until 2026-01-11 20:01 KST/);
      assert.deepEqual(third.usage.summary(2).days, [{ day: "2026-01-11", runs: 0, silent: 0, kinds: {} }, { day: "2026-01-10", runs: 3, silent: 1, kinds: { remove: 2, search: 1 } }]);
      t += 20 * 60 * MIN + 1;
      assert.equal(third.usage.blocked(), undefined, "open again after the reset");
      third.usage.report(40, t + 60 * MIN);
      assert.equal(third.usage.blocked(), undefined, "40% used is not spent");
      // Regression caught: the bridge took ten searches to a run, but the tool sent one. Queries share a run, and one failing keeps the others.
      const { readAnswer } = await import("../../src/relay/x-search.ts");
      const calls = sent.length;
      await third.x.search("t1", ["a", "b", "c"]);
      assert.deepEqual([sent.length - calls, (sent.at(-1) as unknown as { queries: { q: string }[] }).queries.map((q) => q.q)], [1, ["a", "b", "c"]]);
      assert.deepEqual(third.usage.get(sent.at(-1)!.req_id)?.queries, ["a", "b", "c"], "an answer after a restart knows what was asked");
      const found = (q: string, id: string) => ({ q, ok: true, data: [{ id, author_id: "9", text: q }], includes: { users: [{ id: "9", username: "u" }] } });
      const read = readAnswer({ kind: "search", queries: ["a", "b", "c"] }, { ok: true, results: [found("b", "2"), { q: "a", ok: false, error: "quota" }] }) as { results: { query: string; error?: string; posts?: { url: string }[] }[] };
      assert.deepEqual(read.results.map((r) => [r.query, r.error ?? r.posts?.[0]?.url]), [["a", "quota"], ["b", "https://x.com/u/status/2"], ["c", "unknown error"]]);
    }
    // Korean drafts: Korean posts are skipped, a post the model leaves out is not asked again in the same run (no endless loop).
    const { translateBookmarks } = await import("../../src/relay/x-bookmarks-translate.ts");
    const f3 = join(dir, "t.jsonl");
    seed(f3, [{ url: "https://x.com/a/status/1", text: "hello world" }, { url: "https://x.com/b/status/2", text: "안녕 세상" }, { url: "https://x.com/c/status/3", text: "skip me" }]);
    let calls = 0;
    const tr = await translateBookmarks(f3, async (items) => { calls++; return Object.fromEntries(items.filter((i) => i.id !== "3").map((i) => [i.id, `KO:${i.text}`])); });
    assert.deepEqual([tr.done, calls], [2, 1]);
    assert.deepEqual(inboxBookmarks(f3, {}).rows.map((r) => r.ko), ["KO:hello world", undefined, undefined]);
    assert.equal(inboxBookmarks(f3, { query: "KO:hello" }).matched, 1);
    // Sorting: the default keeps the copy's (bookmarked) order; new/old by the post's date with undated last; author by handle.
    const f4 = `${dir}/sort.jsonl`;
    writeFileSync(f4,[{ id: "1", url: "u1", author: "zed", date: "2026-03-01T00:00:00Z", text: "a" }, { id: "2", url: "u2", author: "Amy", text: "b" }, { id: "3", url: "u3", author: "bob", date: "2026-05-01T00:00:00Z", text: "c" }, { id: "4", url: "u4", author: "cat", date: "2026-01-01T00:00:00Z", text: "d" }].map((b) => JSON.stringify(b)).join("\n") + "\n");
    const ids = (sort?: "saved" | "new" | "old" | "author") => inboxBookmarks(f4, sort ? { sort } : {}).rows.map((r) => r.id);
    assert.deepEqual([ids(), ids("new"), ids("old"), ids("author")], [["1", "2", "3", "4"], ["3", "1", "4", "2"], ["4", "1", "3", "2"], ["2", "3", "4", "1"]]);
    // Regression caught: search was AND-only, so finding several topics took one call per word. `|` or OR gives alternatives.
    const q = (query: string) => localBookmarks(f4, { query }).rows.map((r) => r.id);
    assert.deepEqual([q("zed | bob"), q("zed OR amy"), q("zed b | amy b"), q("zed bob"), q("| |").length], [["1", "3"], ["1", "2"], ["2"], [], 4]);
    assert.deepEqual(inboxBookmarks(f4, { query: "bob | cat" }).rows.map((r) => r.id), ["3", "4"]);
    // Classifying: rows off X are never sent, a busy answer is retried, one broken row does not lose the rest, and a refusal
    // that would repeat for every row (bad key, no credit) stops the call instead of coming back as failed rows.
    const { classifyBookmarks } = await import("../../src/relay/x-bookmarks-classify.ts");
    const f5 = `${dir}/classify.jsonl`;
    writeFileSync(f5, [{ id: "1", url: "u1", author: "a", text: "one" }, { id: "2", url: "u2", text: "gone", removedAt: "2026-01-01" }, { id: "3", url: "u3", text: "broken" }, { id: "4", url: "u4", text: "later" }].map((b) => JSON.stringify(b)).join("\n") + "\n");
    const sent: string[] = [];
    let busy = true;
    const nexus = (broken: () => Response) => (async (_url: unknown, init: { body: string }) => {
      const { messages } = JSON.parse(init.body) as { messages: { content: string }[] };
      const { text } = JSON.parse(messages.at(-1)!.content) as { text: string };
      sent.push(text);
      if (busy) { busy = false; return new Response("busy", { status: 503 }); }
      return text === "broken" ? broken() : reply({ lane: "pl", p: 0.912, adult: 0.034, minor: 0 });
    }) as unknown as typeof fetch;
    const reply = (answer: unknown) => Response.json({ model: "open-model", choices: [{ message: { content: JSON.stringify(answer) } }], usage: { total_tokens: 10 } });
    const run = (broken: () => Response, limit: number) => classifyBookmarks(f5, { limit }, { key: () => "fw_test", fetch: nexus(broken), sleep: async () => {} });
    const sorted = await run(() => new Response("boom", { status: 500 }), 3);
    assert.deepEqual(sorted.rows, [{ i: 0, id: "1", author: "a", lane: "pl", p: 0.91, flags: { adult: 0.03, minor: 0 }, text: "one" }]);
    assert.deepEqual([sorted.failed.map((f) => f.id), sorted.next, sorted.total, sorted.models, sent.includes("gone")], [["3"], 3, 4, { "open-model": 1 }, false]);
    // A flag left out, or a lane that is not ours, is a failed row: never "not adult" and never a made-up group.
    for (const answer of [{ lane: "pl", p: 0.9, adult: 0 }, { lane: "x", p: 0.9, adult: 0, minor: 0 }]) {
      assert.deepEqual((await run(() => reply(answer), 4)).failed.map((f) => f.id), ["3"]);
    }
    // Refused midway (usage window spent): the rows before it are kept, and next is the refused row, so none is skipped.
    const cut = await run(() => new Response("window spent", { status: 429 }), 4);
    assert.deepEqual([cut.rows.map((r) => r.id), cut.next, cut.failed], [["1"], 2, []]);
    assert.match(cut.stopped ?? "", /429: window spent/);
    await assert.rejects(classifyBookmarks(f5, {},{ key: () => "fw_test", fetch: (async () => new Response("no credit", { status: 402 })) as unknown as typeof fetch }), /402: no credit/);
    await assert.rejects(classifyBookmarks(f5, {},{ key: () => undefined }), /secret_request/);
    // Answers are saved: a second call over the same rows asks nothing (no key needed), and minAdult only trims what comes back.
    const saved = `${dir}/sorted.json`;
    await classifyBookmarks(f5, {}, { key: () => "fw_test", saved, fetch: nexus(() => reply({ lane: "taste", p: 0.9, adult: 0.7, minor: 0 })) });
    const again = await classifyBookmarks(f5, { minAdult: 0.3 }, { key: () => undefined, saved });
    assert.deepEqual([again.rows.map((r) => r.id), again.failed, again.tokens], [["3"], [], 0]);
    // lanes lists one group over the whole copy in one call; a lane that is not ours is an error, not an empty answer.
    const lane = await classifyBookmarks(f5, { lanes: ["pl"], limit: 5000 }, { key: () => undefined, saved });
    assert.deepEqual([lane.rows.map((r) => r.id), lane.next], [["1", "4"], undefined]);
    await assert.rejects(classifyBookmarks(f5, { lanes: ["llm"] }, { key: () => undefined, saved }), /unknown lane llm/);
    await rm(dir, { recursive: true, force: true });
  }

  passed = true;
} finally {
  await finish(passed);
}
