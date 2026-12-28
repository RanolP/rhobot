// Checks: panel. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { threadForest, titleOf, topicOf } from "../../src/panel/thread-list.ts";
import { finish } from "../check-light.ts";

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

// Amp threads read in the panel: the list (`amp threads list --json`) leniently, newest first, each opening in-panel;
// one thread (`amp threads markdown`) split at its role headings into user/assistant bubbles, raw HTML escaped.
{
  const { parseAmpList, parseAmpTurns, ampLog, ampHeader, AMP_ID } = await import("../../src/panel/amp.ts");
  const { callsItem } = await import("../../src/panel/log-items.ts");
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
    const { linkTitle } = await import("../../src/panel/link-preview.ts");
    for (const u of ["https://localhost/a/status/1", "http://127.0.0.1:4317/api/state", "http://localhost/", "file:///etc/passwd", "nope"]) assert.equal(await linkTitle(u), undefined, u);
    // A kept (translated) preview is served from disk after a restart, without fetching or translating again.
    const { fileLinkPreviewStore } = await import("../../src/panel/link-preview.ts");
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const file = `${mkdtempSync(`${tmpdir()}/linkprev-`)}/p.json`;
    fileLinkPreviewStore(file).set("https://x.com/a/status/9", { title: "hi", author: "@a", ko: "안녕" });
    assert.deepEqual(await linkTitle("https://x.com/a/status/9", fileLinkPreviewStore(file, async () => { throw new Error("translated again"); })), { title: "hi", author: "@a", ko: "안녕" });
  }

  // bt1h. A handoff shows as one status line (spinner, then a check), not a generic tool card in the turn's steps.
  {
    const { handoffItem, logItems, nowDoing } = await import("../../src/panel/log-items.ts");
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

  // bt1b. Regression caught: the agent's browser holds the panel cookie, so a write to a loopback host from it approves deploys, pushes or posts as the user.
  {
    const { loopbackWriteBlocked } = await import("../../src/browser/hub.ts");
    for (const u of ["http://127.0.0.1:4317/api/deploy/decide", "http://localhost:9/api/chat/send", "http://[::1]:4317/api/git/push", "http://panel.localhost/api/requests/answer"]) assert.ok(loopbackWriteBlocked(u, "POST"), u);
    assert.ok(loopbackWriteBlocked("http://127.0.0.1:4317/api/threads/close", "put"));
    assert.ok(!loopbackWriteBlocked("http://127.0.0.1:4317/api/state", "GET"));
    assert.ok(!loopbackWriteBlocked("https://example.com/form", "POST"));
    assert.ok(!loopbackWriteBlocked("not a url", "POST"));
  }

  passed = true;
} finally {
  await finish(passed);
}
