// Checks: the memory itself: notes, blocks, skills, corrections. Its links to GitHub: memory-repos. Run alone:
// node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync as listDir, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentTools } from "../../src/threads/agent-thread.ts";
import { toolCatalog } from "../../src/threads/tools.ts";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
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
    const { withBlocks } = await import("../../src/threads/system-prompt.ts");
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
    const { withBlocks } = await import("../../src/threads/system-prompt.ts");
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

  passed = true;
} finally {
  await finish(passed);
}
