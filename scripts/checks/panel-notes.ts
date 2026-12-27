// Checks: the panel's 노트 page: which notes are documents, their tree, the user's edits. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  // The 노트 page: prompt blocks, skills, to-dos, the private word list and dot folders stay out; a memory path in a note's text
  // opens that note only when it exists, and never inside a link; tables and nested items of a wiki are drawn as such.
  {
    const { linkNotes, noteVisible } = await import("../../src/panel/notes.ts");
    const { markdown } = await import("../../src/panel/whats-new.ts");
    assert.deepEqual(["wiki/a.md", "news/2026-01-01/b.md", "blocks/human.md", "skills/x.md", "todo/x.md", "private/terms.md", ".history/a.md", "wiki/../private/terms.md", "wiki/a.txt", "a.md"].filter(noteVisible), ["wiki/a.md", "news/2026-01-01/b.md"]);
    const html = markdown("see `wiki/a.md`, wiki/none.md, [wiki/a.md](https://x.test/wiki/a.md)\n\n| k | v |\n|---|---|\n| a \\| b | <i>1</i> |\n\n- one\n  - two");
    assert.ok(html.includes("<th>k</th>") && html.includes("<td>a | b</td><td>&lt;i&gt;1&lt;/i&gt;</td>") && html.includes('<li class="in1">two</li>'), html);
    const linked = linkNotes(html, { "wiki/a.md": { id: "wiki/a", title: "에이 <1> (설명)" } });
    assert.equal(linked.match(/<a class="note-link" href="#wiki\/a" title="wiki\/a\.md">에이 &lt;1&gt;<\/a>/g)?.length, 1, linked);
    assert.ok(!linked.includes("<code>에이") && linked.includes("wiki/none.md"), linked);
  }

  // The document tree: a folder is a document whose text is its index.md, a file beside a folder of its name holds that
  // folder's documents, empty and hidden folders are no documents, dated names come latest first, and a path out of the memory
  // or into a hidden folder opens nothing. The stamp moves when a document is made elsewhere in the tree.
  {
    const { OkfMemory } = await import("../../src/memory/okf.ts");
    const { noteTree } = await import("../../src/panel/note-tree.ts");
    const { mkdirSync } = await import("node:fs");
    const memory = new OkfMemory(join(tmp, "note-tree"));
    const put = (path: string, title: string, body = "x") => memory.write(path, { type: "note", title }, body);
    put("wiki/index.md", "위키 목차", "`wiki/art/index.md` and wiki/none.md");
    put("wiki/art/index.md", "그림");
    put("wiki/art/3d.md", "3D");
    put("wiki/pl.md", "언어");
    put("wiki/pl/design.md", "설계");
    put("news/2026-12-01/a.md", "가");
    put("news/2026-12-02/b.md", "나");
    put("private/terms.md", "비밀");
    mkdirSync(join(memory.root, "wiki/empty"));
    // What a moved folder leaves behind: folders with only folders in them.
    mkdirSync(join(memory.root, "old/sub"), { recursive: true });
    const tree = noteTree(memory);
    assert.deepEqual(tree.children("").map((n) => [n.id, n.title]), [["wiki", "위키"], ["news", "소식"]]);
    assert.deepEqual(tree.children("wiki").map((n) => [n.id, n.title, n.kids]), [["wiki/art", "그림", true], ["wiki/pl", "언어", true]]);
    assert.deepEqual(tree.children("news").map((n) => n.id), ["news/2026-12-02", "news/2026-12-01"]);
    const page = tree.page("wiki/pl/design");
    assert.deepEqual([page?.file, page?.crumbs.map((c) => c.title)], ["wiki/pl/design.md", ["위키", "언어"]]);
    assert.deepEqual(tree.page("wiki")?.links, { "wiki/art/index.md": { id: "wiki/art", title: "그림", uuid: memory.concept("wiki/art/index.md")?.uuid } });
    // A document opens by its uuid and by the place it had, and shows where it is now; a hidden one opens by neither.
    const art = tree.page("wiki/art")?.uuid as string;
    memory.move([{ from: "wiki/art/", to: "wiki/pl/art/" }]);
    assert.deepEqual([tree.page(art)?.id, tree.page("wiki/art")?.id, tree.page("wiki/art/3d")?.id], ["wiki/pl/art", "wiki/pl/art", "wiki/pl/art/3d"]);
    assert.deepEqual(tree.children(art).map((n) => n.id), ["wiki/pl/art/3d"]);
    assert.equal(tree.page(memory.concept("private/terms.md")?.uuid as string), undefined);
    memory.move([{ from: "wiki/pl/art/", to: "wiki/art/" }]);
    assert.deepEqual([tree.page("news")?.file, tree.page("news")?.body], [undefined, ""]);
    for (const id of ["private", "private/terms", "wiki/../private/terms", "../note-tree/wiki", "", "none"]) assert.equal(tree.page(id), undefined, id);
    // The work pane also looks into skills and blocks, which the tree and its edits leave out; the word filter stays shut.
    memory.skillWrite("do-it", "when", "steps");
    assert.ok(tree.peek("skills/do-it")?.body.includes("steps") && tree.page("skills/do-it") === undefined);
    assert.equal(tree.peek("wiki/pl/design")?.id, "wiki/pl/design");
    for (const id of ["private/terms", memory.concept("private/terms.md")?.uuid as string, "skills/../private/terms", "skills/none", "skills", ""]) assert.equal(tree.peek(id), undefined, id);
    assert.deepEqual(tree.search("설계").map((h) => [h.id, h.where]), [["wiki/pl/design", "위키 / 언어"]]);
    const before = JSON.stringify(tree.stamp("wiki"));
    assert.equal(JSON.stringify(tree.stamp("wiki")), before);
    put("news/2026-12-02/c.md", "다");
    assert.notEqual(JSON.stringify(tree.stamp("wiki")), before);
  }

  // The user's edits on a page: a part lands at its place, or where it moved to when rhobot wrote meanwhile; a part that
  // changed or stands twice is refused and nothing is written over; the other fields stay. A new document gets a free name
  // inside its parent, and hidden folders take no edit.
  {
    const { OkfMemory } = await import("../../src/memory/okf.ts");
    const { noteTree } = await import("../../src/panel/note-tree.ts");
    const { bareMark, nextMark } = await import("../../src/panel/notes.ts");
    const memory = new OkfMemory(join(tmp, "note-edit"));
    memory.write("wiki/a.md", { type: "wiki", title: "가", tags: ["t"], source: "s" }, "하나\n\n둘\n\n둘");
    memory.write("private/terms.md", { type: "note" }, "x");
    const tree = noteTree(memory);
    assert.equal(tree.edit("wiki/a", 4, "둘", "셋"), true);
    assert.equal(memory.concept("wiki/a.md")?.body, "하나\n\n셋\n\n둘");
    memory.patch("wiki/a.md", "하나", "앞에 더\n\n하나");
    assert.equal(tree.edit("wiki/a", 4, "셋", "넷"), true);
    assert.equal(tree.edit("wiki/a", 4, "셋", "다섯"), false);
    assert.equal(tree.edit("wiki/a", 0, "", "덮기"), false);
    memory.patch("wiki/a.md", "넷", "둘");
    assert.equal(tree.edit("wiki/a", 1, "둘", "여섯"), false);
    assert.equal(memory.concept("wiki/a.md")?.body, "앞에 더\n\n하나\n\n둘\n\n둘");
    // A line rhobot made longer while the user wrote in it is not overwritten by half.
    memory.patch("wiki/a.md", "하나", "하나와 반");
    assert.equal(tree.edit("wiki/a", 7, "하나", "하나 고침"), false);
    assert.ok(memory.concept("wiki/a.md")?.body.includes("\n하나와 반\n"));
    tree.rename("wiki/a", "나");
    const { title, tags, source, type } = memory.concept("wiki/a.md") ?? {};
    assert.deepEqual([title, tags, source, type], ["나", ["t"], "s", "wiki"]);
    assert.deepEqual([tree.create("wiki", "새 글: 1"), tree.create("wiki", "새 글 1"), tree.create("wiki/a", "Index")], ["wiki/새-글-1", "wiki/새-글-1-2", "wiki/a/index-2"]);
    assert.equal(tree.edit("wiki/새-글-1", 0, "", "첫 줄"), true);
    assert.equal(tree.page("wiki/새-글-1")?.body, "첫 줄");
    assert.equal(tree.edit("wiki", 0, "", "폴더 글"), true);
    assert.equal(memory.concept("wiki/index.md")?.body, "폴더 글");
    for (const f of [() => tree.edit("private/terms", 0, "x", "y"), () => tree.create("private", "z"), () => tree.rename("wiki/../private/terms", "z"), () => tree.create("", "z")]) assert.throws(f);
    assert.deepEqual(["  - [x] a", "3. a", "* a", "글"].map(nextMark), ["  - [ ] ", "4. ", "* ", ""]);
    assert.deepEqual(["- ", "2.", "- [ ] ", "- a", "", "-a"].map(bareMark), [true, true, true, false, false, false]);
  }

  // A note's text in blocks: each block's place gives its own source back, list items nest by indent, and a fence or a table
  // stays one block.
  {
    const { noteBlocks } = await import("../../src/panel/notes.ts");
    const body = "# 제목\n첫 줄\n둘째 줄\n\n- 하나\n    이어짐\n  - [x] 둘\n- 셋\n3. 넷\n\n```\n- 코드\n\n끝\n```\n| a |\n|---|\n| b |\n> 인용\n> 둘\n---";
    const blocks = noteBlocks(body);
    assert.deepEqual(blocks.map((b) => body.slice(b.from, b.to)), ["# 제목", "첫 줄\n둘째 줄", "- 하나\n    이어짐", "  - [x] 둘", "- 셋", "3. 넷", "```\n- 코드\n\n끝\n```", "| a |\n|---|\n| b |", "> 인용\n> 둘", "---"]);
    assert.deepEqual(blocks.filter((b) => b.kind === "item").map((b) => [b.text, b.depth, b.mark, b.done]), [["하나 이어짐", 0, "-", undefined], ["둘", 1, "-", true], ["셋", 0, "-", undefined], ["넷", 0, "3.", undefined]]);
  }
  passed = true;
} finally {
  await finish(passed);
}
