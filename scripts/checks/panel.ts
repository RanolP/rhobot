// Checks: panel. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { startPanel, threadForest, titleOf, topicOf } from "../../src/panel/panel.ts";
import { tmp, logs, until, finish } from "../check-light.ts";

// A split-off channel is named by its fixed topic; the conversation's own title (its first message) stays as the subtitle.
{
  const ev = (type: string, payload: unknown) => ({ direction: "in" as const, event: { type, payload } as never });
  const log = [ev("thread.split", { title: "스크럼", brief: "b" }), ev("webchat.message", { text: "왜 직전 스크럼 못 읽니" })];
  assert.equal(topicOf(log), "스크럼");
  assert.equal(titleOf(log), "왜 직전 스크럼 못 읽니");
  assert.equal(topicOf([ev("webchat.message", { text: "hello" })]), undefined);
  const node = threadForest([{ id: "t", title: "왜 직전 스크럼 못 읽니", topic: "스크럼", origin: { interface: "WebChat" }, channel: true }], []).live[0]?.node;
  assert.equal(node?.topic, "스크럼");
}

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

// Amp threads read in the panel: the list (`amp threads list --json`) leniently, newest first, each opening in-panel;
// one thread (`amp threads markdown`) split at its role headings into user/assistant bubbles, raw HTML escaped.
{
  const { parseAmpList, parseAmpTurns, ampLog, ampHeader, AMP_ID } = await import("../../src/panel/amp.ts");
  const { callsItem } = await import("../../src/panel/panel.ts");
  const { formatText } = await import("../../src/panel/format.ts");
  const list = parseAmpList(JSON.stringify([{ id: "T-1", title: "old", updated: "2026-01-01T00:00:00Z" }, { id: "T-2", title: "<b>new</b>", updated: "2026-02-01T00:00:00Z" }, { title: "no id" }]));
  assert.equal(list.length, 2);
  assert.equal(list[0]?.id, "T-2");
  // Claude cloud sessions: the transcript lines a session's hook pushed become bubbles and joined tool steps; sidechain and
  // wrapped notices stay out; the report closes a finished session; nothing in the module reads a credential.
  {
    const { ccItems, ccLog, ccRows } = await import("../../src/panel/claude-cloud.ts");
    const items = ccItems([
      { type: "user", message: { content: "고쳐 줘" } },
      { type: "assistant", message: { content: [{ type: "text", text: "볼게" }, { type: "tool_use", id: "tu1", name: "Bash", input: { command: "ls" } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu1", content: "a.ts" }] } },
      { type: "user", message: { content: "<system-reminder>x</system-reminder>" } },
      { type: "assistant", isSidechain: true, message: { content: "sub" } },
      { type: "summary" },
      null,
    ]);
    assert.deepEqual(items, [{ kind: "user", text: "고쳐 줘" }, { kind: "assistant", text: "볼게" }, { kind: "calls", calls: [{ name: "Bash", input: { command: "ls" }, result: { text: "a.ts" } }] }]);
    const s = { id: "rt_0123456789ab", threadId: "t", title: "build", at: "2026-01-01T00:00:00Z", status: "done" as const, report: "all green" };
    assert.ok(JSON.stringify(ccLog(s, [], callsItem).log).includes("all green"));
    assert.deepEqual(ccRows([s]).map((r) => r.status), ["끝남"]);
    const src = await readFile(new URL("../../src/panel/claude-cloud.ts", import.meta.url), "utf8");
    assert.ok(!/find-generic-password|api\.anthropic\.com|accessToken/.test(src), "the panel reads no claude.ai credential");
    // A session row links to /cc/<remote task id>: every route pattern (server page, client VIEW, the view's matcher) takes that id.
    for (const file of ["../../src/panel/pages.ts", "../../src/panel/app/api.ts", "../../src/panel/app/main.tsx"]) {
      const text = await readFile(new URL(file, import.meta.url), "utf8");
      const ccPart = /cc\\\/\(?([^|)]+)\)?/.exec(text)?.[1];
      assert.ok(ccPart !== undefined && new RegExp(`^${ccPart}$`).test(s.id), `${file}: /cc/ route does not take ${s.id} (${ccPart})`);
    }
  }
  const md = "# Fix the bug\n\n## User\n\nwhy <script>x</script>?\n\n## Assistant\n\nBecause:\n\n```\n## User\n```\n\n- one\n\n## User\n\nok\n";
  const turns = parseAmpTurns(md);
  assert.deepEqual(turns.map((t) => t.role), ["user", "assistant", "user"], JSON.stringify(turns));
  assert.ok(turns[1]?.text.includes("## User"), "a heading inside a code fence is not a turn");
  const page = ampLog({ at: 1, md }, callsItem).log;
  assert.deepEqual(page.map((x) => (x.kind === "msg" ? x.side : x.kind)), ["in", "out", "in"]);
  // The words go to the page as written; the page's formatter is what escapes them.
  assert.ok(page[0]?.kind === "msg" && page[0].text?.includes("<script>") && !formatText(page[0].text, page[0].format).includes("<script>"));
  assert.ok(ampHeader("T-2").some((p) => p.href === "https://ampcode.com/threads/T-2"));
  assert.deepEqual(parseAmpTurns("## User\n\nhi\n\n## User\n\n**Tool Result:** `TU-1`\n\nout\n").map((t) => t.role), ["user", "tool"]);
  // An unclosed fence the user typed does not swallow the turns after it.
  assert.deepEqual(parseAmpTurns("## User\n\nsee\n```ts\nconst a = 1\n\n## Assistant\n\nok\n\n## User\n\nnext\n").map((t) => t.role), ["user", "assistant", "user"]);
  assert.deepEqual(parseAmpTurns("plain notes").map((t) => t.role), ["assistant"]);
  // What the thread runs on: the last model/effort/mode anywhere in the export, else the transcript's last switch; shown in the header.
  const { parseAmpMeta, ampSwitched, ampModelId } = await import("../../src/panel/amp.ts");
  const meta = parseAmpMeta(JSON.stringify({ id: "T-2", agentMode: "smart", messages: [{ meta: { model: "anthropic/claude-opus-5-5" } }, { meta: { model: "openai/gpt-6.1-sol", effort: "high" } }] }));
  assert.deepEqual([meta.model, meta.effort, meta.mode], ["openai/gpt-6.1-sol", "high", "smart"], JSON.stringify(meta));
  assert.equal(ampModelId("anthropic/claude-opus-5-5"), "claude-opus-5-5");
  assert.deepEqual(ampSwitched("## Assistant\n\nSwitched to Claude Opus 5.5 · Medium\n\nhi\n\nSwitched to GPT-6.1 Sol · High\n"), { model: "GPT-6.1 Sol", effort: "High" });
  const head = ampHeader("T-2", { model: "openai/gpt-6.1-sol", effort: "high", mode: "smart" }).map((p) => p.t);
  assert.ok(head.includes("gpt-6.1-sol") && head.includes("high") && head.includes("mode smart"), head.join(" "));
  // Tool uses and their results join into one run of steps with parsed input and the output text, not escaped JSON.
  const { ampItems } = await import("../../src/panel/amp.ts");
  const toolMd = '## User\n\ngo\n\n## Assistant\n\nLooking.\n\n**Tool Use:** `shell_command`\n\n```json\n{"command": "ls"}\n```\n\n## User\n\n**Tool Result:** `TU-1`\n\n```\n{"output": "a\\nb", "exitCode": 0}\n```\n\n## Assistant\n\n**Tool Use:** `Read`\n\n```json\n{"path": "x"}\n```\n\n## User\n\n**Tool Result:** `TU-2`\n\n```\n{"output": "nope", "exitCode": 1}\n```\n\n## Assistant\n\nDone.\n';
  const items = ampItems(parseAmpTurns(toolMd));
  assert.deepEqual(items.map((i) => i.kind), ["user", "assistant", "calls", "assistant"], JSON.stringify(items));
  const calls = items[2]?.kind === "calls" ? items[2].calls : [];
  assert.deepEqual(calls.map((c) => [c.name, c.input, c.result?.text, c.result?.error]), [["shell_command", { command: "ls" }, "a\nb", undefined], ["Read", { path: "x" }, "nope", true]]);
  // A huge tool result (a file read) is cut to its head so one fold cannot make the page megabytes.
  const bigMd = toolMd.replace('"a\\nb"', `"${"x".repeat(50_000)}"`);
  const bigText = (ampItems(parseAmpTurns(bigMd))[2] as { calls: { result?: { text?: string } }[] }).calls[0]?.result?.text ?? "";
  assert.ok(bigText.length < 5000 && bigText.includes("자 생략"), String(bigText.length));
  const drawn = ampLog({ at: 1, md: toolMd }, callsItem).log;
  assert.ok(drawn.some((x) => x.kind === "calls" && x.count === 2 && x.failed === 1) && !JSON.stringify(drawn).includes("Tool Result"), JSON.stringify(drawn));
  // A long thread draws only its newest items, with a button for the older ones; a short one has no button.
  const long = Array.from({ length: 5 }, (_, i) => `## User\n\nq${i}\n\n## Assistant\n\na${i}\n`).join("\n");
  const tail2 = ampLog({ at: 1, md: long }, callsItem, 2);
  assert.deepEqual([tail2.log.map((x) => (x.kind === "msg" ? x.text : "")), tail2.more], [["q4", "a4"], 8]);
  // An item keeps its id when older ones are loaded above it, so its row stays.
  assert.deepEqual(ampLog({ at: 1, md: long }, callsItem, 4).log.slice(-2).map((x) => x.id), tail2.log.map((x) => x.id));
  assert.equal(ampLog({ at: 1, md: long }, callsItem).more, 0);
  assert.ok(AMP_ID.test("T-019b1c2d-aaaa") && !AMP_ID.test("T-../x") && !AMP_ID.test("--help"));
}

let passed = false;
try {
  // bt1a. Regression caught: bare URLs in chat messages (footnotes "[1]: https://...") showed as plain text, not links.
  {
    const { telegramHtml, autolink, formatText, emptyLine } = await import("../../src/panel/format.ts");
    // A list that could not be read never says it is empty.
    assert.deepEqual([emptyLine(true, false, "없어."), emptyLine(false, true, "없어."), emptyLine(false, false, "없어.")], ["없어.", "지금은 읽지 못했어.", "불러오는 중…"]);
    const html = telegramHtml("[1]: https://x.com/a/status/1?s=20&amp;t=2.\n<b>x</b>");
    assert.ok(html.includes('<a href="https://x.com/a/status/1?s=20&amp;t=2" data-autolink'), html);
    assert.ok(html.includes(">x.com/a/status/1</a>."), html);
    const linked = '<a href="https://e.com" target="_blank" rel="noreferrer">https://e.com</a>';
    assert.equal(autolink(linked), linked);
    // Regression caught: a link to the panel's own page named 127.0.0.1, which does not open for a reader on another host.
    for (const to of ["http://127.0.0.1:7333/notes#a-1", "http://localhost:7333/notes#a-1", "/notes#a-1"]) {
      assert.equal(formatText(`<a href="${to}">note</a>`, "telegram"), '<a href="/notes#a-1">note</a>', to);
    }
    assert.ok(formatText("http://127.0.0.1:7333/notes#a-1", "user").startsWith('<a href="/notes#a-1"'));
    for (const other of ["http://127.0.0.1:3000/notes", "https://e.com/notes"]) assert.ok(formatText(`<a href="${other}">x</a>`, "telegram").startsWith(`<a href="${other}" target="_blank"`), other);
    assert.ok(!formatText('<a href="//evil.example/x">x</a>', "telegram").includes("<a "));
    // Regression caught: a code block that names its language showed its own tag as text and had no colours.
    const code = formatText('<pre><code class="language-lumo">// a &lt; b\nproof fits(n: usize) requires n &lt; 2 = {}</code></pre>', "telegram");
    assert.equal(code, '<pre><code class="language-lumo"><span class="hl-c">// a &lt; b</span>\n<span class="hl-k">proof</span> <span class="hl-f">fits</span>(n: <span class="hl-t">usize</span>) <span class="hl-k">requires</span> n &lt; <span class="hl-n">2</span> = {}</code></pre>');
    assert.ok(formatText('```ts\nconst a = "<b>";\n```', "markdown").includes('<span class="hl-k">const</span> a = <span class="hl-s">&quot;&lt;b&gt;&quot;</span>;'));
    assert.equal(formatText("<pre>const a</pre>", "telegram"), "<pre>const a</pre>");
    assert.ok(!formatText('<b class="language-x">x</b><a class="language-x">y</a>', "telegram").includes("<a"));
    const { linkTitle } = await import("../../src/panel/panel.ts");
    for (const u of ["https://localhost/a/status/1", "http://127.0.0.1:4317/api/state", "http://localhost/", "file:///etc/passwd", "nope"]) assert.equal(await linkTitle(u), undefined, u);
    // A kept (translated) preview is served from disk after a restart, without fetching or translating again.
    const { fileLinkPreviewStore } = await import("../../src/panel/panel.ts");
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const file = `${mkdtempSync(`${tmpdir()}/linkprev-`)}/p.json`;
    fileLinkPreviewStore(file).set("https://x.com/a/status/9", { title: "hi", author: "@a", ko: "안녕" });
    assert.deepEqual(await linkTitle("https://x.com/a/status/9", fileLinkPreviewStore(file, async () => { throw new Error("translated again"); })), { title: "hi", author: "@a", ko: "안녕" });
  }

  // bt1h. A handoff shows as one status line (spinner, then a check), not a generic tool card in the turn's steps.
  {
    const { handoffItem, logItems, nowDoing } = await import("../../src/panel/panel.ts");
    const call = { name: "mcp__rhobot-core__handoff", input: { document: "본 작업: x" } };
    const state = (calls: Parameters<typeof handoffItem>[1], movedOn: boolean) => { const x = handoffItem("e", calls, movedOn); return x?.kind === "handoff" ? x.state : undefined; };
    assert.deepEqual([state([call], false), state([{ ...call, result: { text: "ok" } }], false), state([call], true), state([{ name: "Read", input: {} }], false)], ["running", "done", "done", undefined]);
    const at = "2026-12-20T03:00:00.000Z";
    const ev = { id: "e1", type: "webchat.message", source: "webchat", createdAt: at, payload: { text: "hi" } };
    assert.deepEqual(logItems([{ direction: "in", event: ev } as never], new Map([["e1", [call]]])).log.map((x) => x.kind), ["day", "msg", "handoff"]);
    // The next session's thread.continue completes the mark and has no row of its own.
    const cont = { id: "c1", type: "thread.continue", source: "thread", createdAt: at, payload: { text: "[handoff continue] go on" } };
    const done = logItems([{ direction: "in", event: ev }, { direction: "in", event: cont }] as never, new Map([["e1", [call]]])).log;
    assert.deepEqual(done.slice(1), [done[1], { id: "handoff:e1", kind: "handoff", state: "done" }]);
    // A context-fill event is its share, not a raw JSON bubble.
    const u = { id: "u1", type: "usage.threshold", source: "observer", createdAt: at, payload: { threadId: "t", sessionId: "s", ratio: 0.127525 } };
    assert.deepEqual(logItems([{ direction: "in", event: u } as never]).log[1], { id: "u1", kind: "usage", at, ratio: 0.127525 });
    // Every item has its own id, also when one event sits in the log twice: the page keeps a row per id.
    const twice = logItems([{ direction: "in", event: ev }, { direction: "out", event: ev }] as never, new Map([["e1", [{ name: "Read", input: {} }]]])).log.map((x) => x.id);
    assert.equal(new Set(twice).size, twice.length, twice.join());
    // What a running turn is on: its last call until that comes back.
    assert.equal(nowDoing([{ name: "Grep", input: { pattern: "abc" } }]), "코드 검색 · abc");
    assert.equal(nowDoing([{ name: "Grep", input: { pattern: "abc" }, result: { text: "" } }]), undefined);
  }

  // bt1x. The web panel has the bookmark inbox page: its view path is routed and its API reads the untriaged copy.
  {
    const { inboxBookmarks } = await import("../../src/relay/x-bookmarks-import.ts");
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const f = `${mkdtempSync(`${tmpdir()}/xb-`)}/x.jsonl`;
    writeFileSync(f, [{ id: "1", url: "https://x.com/a/status/1", author: "a", text: "keep" }, { id: "2", url: "https://x.com/b/status/2", author: "b", text: "gone", removedAt: "2026-12-01" }].map((r) => JSON.stringify(r)).join("\n") + "\n");
    const page = inboxBookmarks(f, { offset: 0, query: "", sort: "saved" });
    assert.equal(page.left, 1);
    assert.deepEqual(page.rows.map((r) => r.id), ["1"]);
  }

  // bt1y. A bookmark's media comes from the FxTwitter body: twimg photos/videos (and the quoted post's) pass, other hosts and
  // non-numeric ids give nothing.
  {
    const { parseFxMedia, xMedia } = await import("../../src/relay/x-media.ts");
    const r = parseFxMedia({ tweet: { media: { all: [{ type: "video", url: "https://video.twimg.com/a.mp4", thumbnail_url: "https://pbs.twimg.com/t.jpg" }, { type: "photo", url: "https://evil.example/x.jpg" }] }, quote: { author: { screen_name: "q" }, text: "t", media: { all: [{ type: "photo", url: "https://pbs.twimg.com/p.jpg" }] } } } });
    assert.deepEqual(r.media.map((m) => m.url), ["https://video.twimg.com/a.mp4"]);
    assert.equal(r.quote?.media[0]?.url, "https://pbs.twimg.com/p.jpg");
    let called = false;
    assert.deepEqual(await xMedia("../x", (async () => { called = true; return new Response("{}"); }) as typeof fetch), { media: [] });
    assert.equal(called, false);
  }

  // bt1q. Quick replies to a selected phrase come from the model's answer, not a fixed list; junk in the answer is dropped.
  {
    const { parseQuickReplies, claudeQuickReplies } = await import("../../src/panel/quick-replies.ts");
    assert.deepEqual(parseQuickReplies('네.\n["지워", "남겨 둬", "지워", 3, ""]'), ["지워", "남겨 둬"]);
    assert.deepEqual(parseQuickReplies("no json"), []);
    const fake = (async () => new Response(JSON.stringify({ content: [{ type: "text", text: '["왜?", "더 자세히"]' }], usage: { input_tokens: 10, output_tokens: 5 } }))) as unknown as typeof fetch;
    assert.deepEqual(await claudeQuickReplies({ oauthToken: "t", fetchImpl: fake })("그대로 지워도 돼?", "로그 그대로 지워도 돼?"), ["왜?", "더 자세히"]);
  }

  // bt1r. Feedforward: only words that are in the message and matter get a hint; a mark follows its words through edits
  // elsewhere, goes when they are edited, and words already answered in parentheses are not marked again.
  {
    const { parseHints, hintRanges, claudeFeedforward } = await import("../../src/panel/feedforward.ts");
    const { hintField, marksOf, setHints } = await import("../../src/panel/app/hints.ts");
    const { EditorState } = await import("@codemirror/state");
    const { EditorView } = await import("@codemirror/view");
    const text = "다음 주에 애들이랑 갈 데 찾아 줘";
    const answer = JSON.stringify([
      { quote: "애들", ask: "몇 살이야?", ui: "scale", options: [3, "", 6, 9], guess: 2, impact: 5 },
      { quote: "다음 주", ask: "언제?", ui: "dates", options: [{ label: "주말", from: "2027-01-02", to: "2027-01-03" }, { label: "없는 날", from: "2027-02-30" }], guess: 0, impact: 4 },
      { quote: "갈 데", ask: "어떤 데?", ui: "choice", options: ["공원", "박물관"], guess: 0, impact: 2 },
      { quote: "없는 말", ask: "?", ui: "choice", options: ["a", "b"], impact: 5 },
      { quote: "찾아", ask: "?", ui: "choice", options: ["하나"], impact: 5 },
    ]);
    const hints = parseHints(`네.\n${answer}`, text);
    assert.deepEqual(hints, [
      { quote: "애들", ask: "몇 살이야?", ui: "scale", options: [{ label: "3" }, { label: "6" }, { label: "9" }], guess: 1 },
      { quote: "다음 주", ask: "언제?", ui: "dates", options: [{ label: "주말", from: "2027-01-02", to: "2027-01-03" }], guess: 0 },
    ]);
    // A shape missing its data on any option falls back to the list; with it, the data is kept.
    const one = (h: object) => parseHints(JSON.stringify([{ quote: "애들", ask: "?", impact: 5, ...h }]), text)[0];
    const points = [{ label: "담백", x: -1, y: 3, note: "안녕하세요." }, { label: "발랄", x: 1, y: 0 }];
    assert.equal(one({ ui: "pad", options: points })?.ui, "choice");
    assert.deepEqual(one({ ui: "pad", options: points, axes: { x: ["차분", "신남"], y: ["짧게", "길게"] } })?.options[0], { label: "담백", x: -1, y: 1, note: "안녕하세요." });
    assert.equal(one({ ui: "colors", options: [{ label: "남색", color: "#112233" }, { label: "빨강", color: "red;x" }] })?.ui, "choice");
    assert.deepEqual(one({ ui: "choice", options: [{ label: "야외", emoji: "🌳", note: "공원" }, { label: "실내", emoji: "in" }] })?.options, [{ label: "야외", emoji: "🌳", note: "공원" }, { label: "실내" }]);
    const { feedforwardPrompt } = await import("../../src/panel/feedforward.ts");
    assert.ok(feedforwardPrompt(text, "", new Date(2026, 11, 22)).includes("2026-12-22 Tue, 2026-12-23 Wed"));
    const { rangeText } = await import("../../src/panel/app/hint-card.ts");
    assert.equal(rangeText("2026-12-28", "2027-01-03", "2026-12-22"), "12월 28일(월)~1월 3일(일)");
    assert.equal(rangeText("2026-12-26", "2026-12-26", "2026-12-22"), "12월 26일(토)");
    assert.equal(rangeText("2028-05-01", "2028-05-02", "2026-12-22"), "2028년 5월 1일(월)~2일(화)");
    // Regression caught: a video cut off by a restart of the host stayed dead, and pressing it again showed nothing at all.
    const { errorJudge } = await import("../../src/panel/app/player.ts");
    const judged = (...errors: [number, number, boolean][]) => {
      const judge = errorJudge();
      return errors.map((e) => judge.next(...e));
    };
    // A load begun during the restart ends as code 4: once the host answers again it is loaded, also when a reload met the restart.
    assert.deepEqual(judged([4, 502, true], [4, 0, false], [4, 206, false]), ["wait", "wait", "load"]);
    assert.deepEqual(judged([2, 206, true], [4, 0, true], [4, 206, false]), ["load", "wait", "load"]);
    assert.deepEqual(judged([4, 502, true], [4, 206, false], [4, 0, true], [4, 206, false]), ["wait", "load", "wait", "load"]);
    assert.match(judged([4, 404, true])[0] ?? "", /없어졌어/);
    assert.match(judged([4, 206, true], [4, 206, true])[1] ?? "", /못 여는/);
    assert.match(judged(...Array.from({ length: 10 }, (): [number, number, boolean] => [2, 0, false])).at(-1) ?? "", /다시 누르면/);
    assert.deepEqual(parseHints("no json", text), []);
    const fake = (async () => new Response(JSON.stringify({ content: [{ type: "text", text: answer }] }))) as unknown as typeof fetch;
    assert.equal((await claudeFeedforward({ oauthToken: "t", fetchImpl: fake })(text, "")).length, 2);
    assert.deepEqual(hintRanges(text, hints).map((r) => text.slice(r.from, r.to)), ["다음 주", "애들"]);
    assert.deepEqual(hintRanges("애들(9)이랑 가", hints), []);
    let state = EditorState.create({ doc: text, extensions: [hintField] });
    const quotes = () => marksOf(state.field(hintField).deco).map((m) => state.sliceDoc(m.from, m.to));
    state = state.update({ effects: setHints.of(hintRanges(text, hints)) }).state;
    state = state.update({ changes: { from: 0, insert: "혹시 " } }).state;
    assert.deepEqual(quotes(), ["다음 주", "애들"]);
    // Regression caught: the underline is a decoration inside the text, which the editor does not draw while an IME is composing there (every Korean message at rest).
    assert.equal(state.facet(EditorView.decorations).length, 0);
    state = state.update({ changes: { from: state.doc.toString().indexOf("들"), to: state.doc.toString().indexOf("들") + 1 } }).state;
    assert.deepEqual(quotes(), ["다음 주"]);
  }

  // bt1b. Regression caught: the agent's browser holds the panel cookie, so a write to a loopback host from it approves deploys, pushes or posts as the user.
  {
    const { loopbackWriteBlocked } = await import("../../src/browser/hub.ts");
    for (const u of ["http://127.0.0.1:4317/api/deploy/decide", "http://localhost:9/api/chat/send", "http://[::1]:4317/api/git/push", "http://panel.localhost/api/requests/answer"]) assert.ok(loopbackWriteBlocked(u, "POST"), u);
    assert.ok(loopbackWriteBlocked("http://127.0.0.1:4317/api/threads/close", "put"));
    assert.ok(!loopbackWriteBlocked("http://127.0.0.1:4317/api/state", "GET"));
    assert.ok(!loopbackWriteBlocked("https://example.com/form", "POST"));
    assert.ok(!loopbackWriteBlocked("not a url", "POST"));
  }

  // bt2. Regression caught: the agent's GitHub reads issue anything but a GET, let a path escape the contents endpoint (.. segments) or a malformed repo through, fail to decode base64 file text, dump binary files, or lose the directory/tree listing.
  {
    const { GithubReads } = await import("../../src/github/reads.ts");
    const calls: string[][] = [];
    const answers: Record<string, unknown> = {
      "repos/o/r": { default_branch: "main" },
      "repos/o/r/git/trees/main": { tree: [{ path: "docs", type: "tree" }, { path: "docs/frev.md", type: "blob", size: 5 }, { path: "src/a.ts", type: "blob", size: 9 }] },
      "repos/o/r/contents/docs/frev.md": { type: "file", encoding: "base64", content: Buffer.from("헬로 frev").toString("base64") },
      "repos/o/r/contents/docs?ref=dev": [{ name: "frev.md", type: "file", size: 5 }, { name: "img", type: "dir" }],
      "repos/o/r/contents/bin": { type: "file", encoding: "base64", content: Buffer.from([1, 0, 2]).toString("base64") },
      "search/code": { total_count: 1, items: [{ path: "docs/frev.md", repository: { full_name: "o/r" } }] },
    };
    const reads = new GithubReads({
      gh: async (args) => {
        calls.push(args);
        const endpoint = args[3] ?? "";
        return endpoint in answers ? { code: 0, stdout: JSON.stringify(answers[endpoint]), stderr: "" } : { code: 1, stdout: "", stderr: "HTTP 404: Not Found" };
      },
    });
    const tree = await reads.tree("https://github.com/o/r.git", undefined, "docs");
    assert.match(tree, /o\/r@main under docs\/: 2 entries/);
    assert.ok(tree.includes("docs/frev.md  (5 B)") && !tree.includes("src/a.ts"));
    assert.equal(await reads.read("o/r", "/docs/frev.md"), "헬로 frev");
    assert.match(await reads.read("o/r", "docs", "dev"), /directory, 2 entries\)\nfrev.md {2}\(5 B\)\nimg\//);
    assert.match(await reads.read("o/r", "bin"), /binary/);
    // A failed run answers with the step and the error itself, not the cleanup lines GitHub writes after it.
    const runReads = new GithubReads({
      gh: async (args) => {
        const e = args[3] ?? "";
        const run = { id: 7, name: "Preview", head_branch: "feat", head_sha: "1234567890", conclusion: "failure", created_at: "2026-01-01T00:00:00Z", display_title: "t" };
        const text = e === "repos/o/r/actions/runs/7" ? JSON.stringify(run)
          : e === "repos/o/r/actions/runs/7/jobs" ? JSON.stringify({ jobs: [{ id: 1, name: "lint", conclusion: "success" }, { id: 2, name: "build", conclusion: "failure", steps: [{ name: "Install", conclusion: "success" }, { name: "Build", conclusion: "failure" }] }, { id: 3, name: "old", conclusion: "cancelled" }] })
          : e === "repos/o/r/actions/jobs/2/logs" ? "2026-01-01T00:00:00.123Z \u001b[31mTS2322 bad type\u001b[0m\n2026-01-01T00:00:01.123Z ##[error]Process completed with exit code 1.\n2026-01-01T00:00:02.123Z Cleaning up orphan processes"
          : undefined;
        // As gh does: a body with escape sequences is refused unless the call allows them.
        if (text?.includes("\u001b") && !args.includes("--allow-escape-sequences")) return { code: 1, stdout: "", stderr: "the response contains terminal escape sequences" };
        return text === undefined ? { code: 1, stdout: "", stderr: "HTTP 410: Gone" } : { code: 0, stdout: text, stderr: "" };
      },
    });
    const failed = await runReads.runs("o/r", 7);
    assert.ok(failed.includes("- lint: success") && failed.includes("stopped at: Build") && failed.includes("  | TS2322 bad type\n  | ##[error]Process completed"), failed);
    assert.ok(!failed.includes("Cleaning up") && failed.includes("no log: ") && failed.includes("410"), failed);
    assert.match(await reads.search("frev", "o/r"), /1 result\(s\) for frev repo:o\/r\no\/r {2}docs\/frev.md/);
    assert.ok(!(await reads.search("frev", "o/r")).includes("incomplete"));
    // A search GitHub cut short (incomplete_results) must not read as the whole answer: "not found" there is not "absent".
    answers["search/code"] = { total_count: 1, incomplete_results: true, items: [{ path: "docs/frev.md", repository: { full_name: "o/r" } }] };
    assert.match(await reads.search("frev", "o/r"), /incomplete/);
    answers["search/code"] = { total_count: 1, items: [{ path: "docs/frev.md", repository: { full_name: "o/r" } }] };
    await assert.rejects(reads.read("o/r", "docs/../../../user"), /"\.\." segments/);
    // Regression caught: "." (the root, as a shell names it) was refused.
    answers["repos/o/r/contents/"] = [{ name: "docs", type: "dir" }];
    assert.match(await reads.read("o/r", "."), /directory, 1 entries\)\ndocs\//);
    assert.equal(await reads.read("o/r", "./docs/frev.md"), "헬로 frev");
    await assert.rejects(reads.read("o/r --method POST", "x"), /owner\/name/);
    await assert.rejects(reads.read("o/r", "missing"), /exited 1: HTTP 404/);
    assert.ok(calls.every((a) => a[0] === "api" && a[1] === "--method" && a[2] === "GET"));
    assert.ok(calls.find((a) => a[3] === "search/code")?.includes("q=frev repo:o/r"));

    // Per-repo grants: nothing reaches gh for an unallowed repo, search must stay inside one allowed repo, and a grant survives a restart.
    const { GithubGrants } = await import("../../src/github/grants.ts");
    const { GithubGrantNeeded } = await import("../../src/github/reads.ts");
    const grantFile = join(tmp, "github-grants.json");
    const grants = new GithubGrants(grantFile);
    const gated = new GithubReads({ gh: async (args) => { calls.push(args); const e = args[3] ?? ""; return e in answers ? { code: 0, stdout: JSON.stringify(answers[e]), stderr: "" } : { code: 1, stdout: "", stderr: "404" }; }, allowed: (r) => grants.allowed(r) });
    const before = calls.length;
    await assert.rejects(gated.read("O/R", "docs/frev.md"), (e: unknown) => e instanceof GithubGrantNeeded && e.repo === "O/R");
    await assert.rejects(gated.search("frev"), /name the repo/);
    assert.equal(calls.length, before);
    grants.stage("req-1", "O/R");
    assert.equal(grants.pendingFor("o/r"), "req-1");
    assert.equal(grants.resolve("other", true), undefined);
    assert.equal(grants.resolve("req-1", false), "o/r");
    assert.equal(grants.allowed("o/r"), false);
    grants.stage("req-2", "o/r");
    grants.resolve("req-2", true);
    const reloaded = new GithubGrants(grantFile);
    assert.ok(reloaded.allowed("O/r") && reloaded.pendingFor("o/r") === undefined);
    assert.equal(await gated.read("o/r", "docs/frev.md"), "헬로 frev");
    await assert.rejects(gated.search("frev org:other", "o/r"), /qualifier/);
    await assert.rejects(gated.read("o/other", "x"), GithubGrantNeeded);
    // A self-assessed grant (no user question) allows the repo and keeps its reason across a restart.
    grants.grant("O/Other", "the user's own repo, named in the task");
    const reread = new GithubGrants(grantFile);
    assert.ok(reread.allowed("o/other") && reread.allowed("o/r"));
    assert.equal(reread.reason("o/OTHER"), "the user's own repo, named in the task");
    assert.equal(reread.reason("o/r"), undefined);

    // Per-repo sandbox domains: bad hosts are refused, widening applies only on approval, narrowing at once, and the list survives a restart.
    const { RepoNetwork, sandboxNetwork } = await import("../../src/code/network.ts");
    const netFile = join(tmp, "code-network.json");
    const net = new RepoNetwork(netFile);
    assert.throws(() => net.missing("o/r", ["https://x.com/path"]), /not a domain/);
    assert.throws(() => net.missing("o/r", ["com"]), /not a domain/);
    assert.throws(() => net.missing("o/r", ["*"]), /not a domain/);
    assert.deepEqual(net.missing("O/R", ["NPM.Corp.com", "*.corp.com", "npm.corp.com"]), ["npm.corp.com", "*.corp.com"]);
    net.stage("n-1", "O/R", ["npm.corp.com"]);
    assert.deepEqual(net.resolve("n-1", false), { repo: "o/r", domains: ["npm.corp.com"] });
    assert.deepEqual(net.domains("o/r"), []);
    net.stage("n-2", "o/r", ["npm.corp.com", "*.corp.com"]);
    assert.equal(net.resolve("other", true), undefined);
    net.resolve("n-2", true);
    assert.deepEqual(new RepoNetwork(netFile).domains("O/r"), ["npm.corp.com", "*.corp.com"]);
    assert.deepEqual(net.missing("o/r", ["npm.corp.com", "api.corp.com"]), ["api.corp.com"]);
    assert.deepEqual(net.remove("o/r", ["*.corp.com"]), ["npm.corp.com"]);
    net.remove("o/r", ["npm.corp.com"]);
    assert.deepEqual(net.list(), {});
    // localhost opens local ports for the repo that lists it and never becomes a domain; a port is not an entry.
    assert.deepEqual(net.missing("o/r", ["localhost"]), ["localhost"]);
    assert.throws(() => net.missing("o/r", ["localhost:3000"]), /not a domain/);
    assert.deepEqual(sandboxNetwork(["a.com"], ["localhost", "b.com"]), { allowedDomains: ["a.com", "b.com"], allowLocalBinding: true });
    assert.deepEqual(sandboxNetwork(["a.com"], ["b.com"]), { allowedDomains: ["a.com", "b.com"] }, "local ports stay shut for a repo that did not ask");
    // file-watch opens only the FSEvents service, never becomes a domain, and does not come along with localhost (above).
    assert.deepEqual(net.missing("o/r", ["file-watch"]), ["file-watch"]);
    assert.deepEqual(sandboxNetwork(["a.com"], ["file-watch"]), { allowedDomains: ["a.com"], allowMachLookup: ["com.apple.FSEvents"] });
  }

  // bu. Regression caught: the panel's Jira login runs without the cookie, lets a second login start while one is running, skips the site choice (or saves the wrong site), never leaves waiting-for-browser after the 5 min timeout, or the client keeps the old site/session after login.
  {
    const { JiraLogin } = await import("../../src/jira/login.ts");
    const saved: Record<string, unknown>[] = [];
    let releaseLogin = undefined as (() => void) | undefined;
    const forced: (boolean | undefined)[] = [];
    let resets = 0;
    const fakeAuth = {
      async login(o: { openBrowser: (url: string) => void | Promise<void>; force?: boolean; timeoutMs?: number }) {
        forced.push(o.force);
        await o.openBrowser("https://auth.example/authorize?x=1");
        await new Promise<void>((resolve, reject) => {
          releaseLogin = resolve;
          setTimeout(() => reject(new Error("no authorization code arrived in time")), o.timeoutMs).unref();
        });
        return { client_id: "c", endpoints: { register: "r", authorize: "a", token: "t" } };
      },
      async credentials() { return saved.at(-1) as never; },
      async save(c: Record<string, unknown>) { saved.push(c); },
    };
    const loginLogs: string[] = []; // the timeout cases fail on purpose and log it
    const release = () => releaseLogin?.();
    const opened: string[] = [];
    const mkLogin = (sites: { id: string; url: string }[], timeoutMs = 5000) => new JiraLogin({ auth: fakeAuth as never, sites: async () => sites, openBrowser: (u) => opened.push(u), reset: () => { resets++; }, timeoutMs, log: (m) => loginLogs.push(m) });
    const one = mkLogin([{ id: "cloud-1", url: "https://one.atlassian.net" }]);
    const baseDeps = { inbox: () => [], threads: () => [], schedules: () => [], requests: () => [], answer: () => false, close: () => false, journal: () => [], mcp: () => [], mcpLogin: { state: () => ({ state: "idle" as const }), start: () => undefined }, sources: () => [], jira: async () => ({ state: "not-logged-in" as const }), conversation: () => undefined, uiAction: () => false, endedThreads: () => [], closeThread: () => undefined, toolCalls: async () => new Map(), composing: () => false, busy: () => new Set<string>(), chatSend: () => "" };
    const pj = await startPanel({ port: 0, token: "tok", deps: { ...baseDeps, jiraLogin: one }, log: (m) => logs.push(m) });
    const postJ = (path: string, body: unknown, cookie = true) => fetch(`http://127.0.0.1:${pj.port}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: "rhobot_panel=tok" } : {}) }, body: JSON.stringify(body) });
    const stateJ = async () => ((await (await fetch(`http://127.0.0.1:${pj.port}/api/state`, { headers: { Cookie: "rhobot_panel=tok" } })).json()) as { connections: { jira: { login: { state: string; url?: string; site?: string; sites?: unknown[]; error?: string } } } }).connections.jira.login;
    assert.equal((await postJ("/api/jira/login", {}, false)).status, 401);
    assert.equal((await stateJ()).state, "idle");
    assert.equal((await postJ("/api/jira/login", { force: true })).status, 200);
    assert.deepEqual([(await stateJ()).state, (await stateJ()).url], ["waiting-for-browser", "https://auth.example/authorize?x=1"]);
    assert.deepEqual(opened, ["https://auth.example/authorize?x=1"]);
    assert.equal((await postJ("/api/jira/login", {})).status, 409); // one login at a time
    assert.equal(forced[0], true);
    releaseLogin?.();
    await until(() => one.state().state === "ok", "the one-site login to finish");
    assert.deepEqual(await stateJ(), { state: "ok", site: "https://one.atlassian.net" });
    assert.equal(saved.at(-1)?.["cloud_id"], "cloud-1");
    assert.ok(resets >= 2);
    assert.equal((await postJ("/api/jira/login", {})).status, 200); // a finished login can be followed by another
    releaseLogin?.();
    await until(() => one.state().state === "ok", "the second login");
    await pj.close();

    const many = mkLogin([{ id: "c-a", url: "https://a.atlassian.net" }, { id: "c-b", url: "https://b.atlassian.net" }]);
    const pm = await startPanel({ port: 0, token: "tok", deps: { ...baseDeps, jiraLogin: many }, log: (m) => logs.push(m) });
    const postM = (path: string, body: unknown) => fetch(`http://127.0.0.1:${pm.port}${path}`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: "rhobot_panel=tok" }, body: JSON.stringify(body) });
    assert.equal((await postM("/api/jira/site", { siteId: "c-a" })).status, 409); // nothing to choose yet
    assert.equal((await postM("/api/jira/login", {})).status, 200);
    releaseLogin?.();
    await until(() => many.state().state === "choose-site", "the site choice");
    assert.equal((await postM("/api/jira/login", {})).status, 409);
    assert.equal((await postM("/api/jira/site", { siteId: "nope" })).status, 409);
    assert.equal((await postM("/api/jira/site", { siteId: "c-b" })).status, 200);
    await until(() => many.state().state === "ok", "the chosen site to be saved");
    assert.equal(saved.at(-1)?.["cloud_id"], "c-b");
    await pm.close();
    // The panel's answer buttons reach the request store: the open request takes its option, anything else is refused.
    const answered: string[] = [];
    const pa = await startPanel({ port: 0, token: "tok", deps: { ...baseDeps, threads: () => [{ id: "t1", origin: { interface: "cli" } }] as never, jiraLogin: one, requests: () => [{ id: "r1", threadId: "t1", kind: "decision" as const, question: "deploy?", options: ["deploy", "discard"] }], answer: (id, text) => id === "r1" && ["deploy", "discard"].includes(text) && answered.push(`${id}:${text}`) > 0 }, log: (m) => logs.push(m) });
    const postA = (body: unknown) => fetch(`http://127.0.0.1:${pa.port}/api/requests/answer`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: "rhobot_panel=tok" }, body: JSON.stringify(body) });
    assert.deepEqual(((await (await fetch(`http://127.0.0.1:${pa.port}/api/sidebar`, { headers: { Cookie: "rhobot_panel=tok" } })).json()) as { waiting: Record<string, number> }).waiting, { t1: 1 }); // the sidebar only counts; answering happens on the thread's chat page
    assert.equal((await postA({ id: "r1", text: "discard" })).status, 200);
    assert.equal((await postA({ id: "r9", text: "discard" })).status, 409);
    assert.equal((await postA({ id: "r1" })).status, 400);
    assert.deepEqual(answered, ["r1:discard"]);
    await pa.close();
    // A busy thread says so in its chat view and in the sidebar; both go when the turn ends.
    const busySet = new Set<string>(["t1"]);
    const pb = await startPanel({ port: 0, token: "tok", deps: { ...baseDeps, threads: () => [{ id: "t1", origin: { interface: "cli" } }] as never, conversation: (id: string) => (id === "t1" ? { open: true, log: [] } : undefined) as never, jiraLogin: one, busy: () => busySet }, log: (m) => logs.push(m) });
    const getB = async (path: string) => (await fetch(`http://127.0.0.1:${pb.port}${path}`, { headers: { Cookie: "rhobot_panel=tok" } })).json() as Promise<{ busy?: string[] | boolean }>;
    assert.equal((await getB("/api/threads/t1/view")).busy, true);
    assert.deepEqual((await getB("/api/sidebar")).busy, ["t1"]);
    busySet.delete("t1");
    assert.equal((await getB("/api/threads/t1/view")).busy, false);
    assert.deepEqual((await getB("/api/sidebar")).busy, []);
    await pb.close();
    // The close button reaches the store: an open request closes (200), an unknown one is refused (409).
    const closedIds: string[] = [];
    const pc = await startPanel({ port: 0, token: "tok", deps: { ...baseDeps, jiraLogin: one, close: (id) => id === "r1" && closedIds.push(id) > 0 }, log: (m) => logs.push(m) });
    const postC = (body: unknown) => fetch(`http://127.0.0.1:${pc.port}/api/requests/close`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: "rhobot_panel=tok" }, body: JSON.stringify(body) });
    assert.equal((await postC({ id: "r1" })).status, 200);
    assert.equal((await postC({ id: "r9" })).status, 409);
    assert.deepEqual(closedIds, ["r1"]);
    await pc.close();

    const slow = mkLogin([{ id: "x", url: "u" }], 50);
    slow.start(false);
    await until(() => slow.state().state === "failed", "the login timeout");
    assert.match((slow.state() as { error: string }).error, /in time/);
    const undecided = mkLogin([{ id: "a", url: "a" }, { id: "b", url: "b" }], 80);
    releaseLogin = undefined;
    undecided.start(false);
    await until(() => releaseLogin !== undefined, "the login to wait for its code");
    release();
    await until(() => undecided.state().state === "choose-site", "the choice");
    await until(() => undecided.state().state === "failed", "the unanswered site choice to time out");
  }

  passed = true;
} finally {
  await finish(passed);
}
