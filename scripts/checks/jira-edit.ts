// Checks: edits of a Jira description, staged and applied together. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  // br. Regression caught: a selector matches the wrong elements or returns pointers that no longer address them, a delete leaves later pointers stale, the HTML written back loses data-local-id or entities, or apply writes anything before every card has passed the drift pre-flight (and the write must be editJiraIssue with the whole HTML and contentFormat html).
  {
    const { select, selectJq, annotated, locate, applyOp, sortKey, parse, serialize } = await import("../../src/jira/html-edit.ts");
    const { JiraEdit, driftToken } = await import("../../src/jira/edit.ts");
    const { JiraMcp } = await import("../../src/jira/mcp.ts");
    const html = '<p data-local-id="a1">셀프체크용 고정 문서입니다.</p><h1 data-local-id="a2">제목</h1><p data-local-id="a3">평범한 <strong>강조</strong> 텍스트</p><h2 data-local-id="a4">첫째</h2><pre data-local-id="a5"><code class="language-python">x = 1\n</code></pre><h2 data-local-id="a6">둘째</h2><table data-local-id="a7"><tbody><tr><td><p>a</p></td><td><p>b</p></td></tr><tr><td><p>c</p></td><td><p>d</p></td><td><p>e</p></td></tr></tbody></table><hr><ul data-local-id="a8"><li data-local-id="a9"><p data-local-id="b1">하나 &amp; 둘</p></li></ul>';
    const doc = parse(html);
    assert.equal(serialize(doc), html, "an untouched description must serialize byte-identical");
    assert.deepEqual(select(doc, "h2"), ["/3", "/5"]);
    assert.deepEqual(select(doc, "tr:nth-child(2) td:nth-child(3)"), ["/6/0/1/2"]);
    assert.deepEqual(select(doc, "strong"), ["/2/1"]);
    assert.deepEqual(select(doc, "pre code.language-python"), ["/4/0"]);
    assert.deepEqual(select(doc, '[data-local-id="a2"]'), ["/1"]);
    assert.throws(() => select(doc, "h2["), /bad selector/);
    assert.deepEqual(selectJq(doc, '.tag == "h2"'), ["/3", "/5"]);
    assert.deepEqual(selectJq(doc, '.attrs["data-local-id"] == "a2" and .text == "제목"'), ["/1"]);
    assert.throws(() => selectJq(doc, "(("), /jq exited/);
    // jq quits on a bad expression without reading its input; more input than a pipe holds makes that an EPIPE every time.
    assert.throws(() => selectJq(parse(`<p>${"x".repeat(4_000_000)}</p>`), "(("), /jq exited \d+:\n.*error/);
    assert.ok(annotated(html).includes('<h2 data-local-id="a4" ptr="/3">첫째</h2>'));
    assert.equal(annotated(html, "/3"), '<h2 data-local-id="a4" ptr="/3">첫째</h2>');
    assert.ok(!serialize(doc).includes("ptr="), "the ptr attribute exists in the shown copy only");
    // pointer ops: deleting /0 shifts later siblings; after lands at index+1 and keeps fragment order; root refused
    const d = parse(html);
    applyOp(d, "/0", "delete", null);
    assert.equal((locate(d, "/0").node as { name: string }).name, "h1");
    applyOp(d, "/0", "after", "<p>x</p><p>y</p>");
    assert.equal(serialize(d).startsWith('<h1 data-local-id="a2">제목</h1><p>x</p><p>y</p><p data-local-id="a3">'), true);
    assert.throws(() => applyOp(d, "", "delete", null), /document root/);
    assert.throws(() => applyOp(d, "/0", "replace", "  "), /needs html/);
    assert.deepEqual(["/2", "/10", "/2/0"].sort(sortKey), ["/2", "/2/0", "/10"]);
    const t = parse(html);
    applyOp(t, "/2/1", "text", "새 강조");
    assert.ok(serialize(t).includes("<strong>새 강조</strong>"));

    // apply pre-flight through the real JiraMcp read and write calls: one editJiraIssue per card, zero on drift
    let card = html;
    const calls: { name: string; args: Record<string, any> }[] = [];
    const mcp = new JiraMcp({ auth: {} as never });
    mcp.call = async (name: string, args: Record<string, any>) => {
      calls.push({ name, args });
      if (name === "getJiraIssue") return { key: args.issueIdOrKey, fields: args.fieldsByKeys === true && args.fields[0] === "description" && args.responseContentFormat === "html" ? { description: card } : {} };
      if (name === "editJiraIssue") return {};
      throw new Error(`unexpected ${name}`);
    };
    const writes = () => calls.filter((c) => c.name === "editJiraIssue");
    const edit = new JiraEdit({ mcp, queueFile: join(tmp, "jira-edit", "queue.json") });
    await assert.rejects(edit.queue({ key: "P-1", op: "delete", selector: "h2" }), /matched 2 nodes/);
    await assert.rejects(edit.queue({ key: "P-1", op: "delete", selector: "nothing" }), /matched nothing/);
    await assert.rejects(edit.queue({ key: "P-1", op: "delete" }), /exactly one of selector/);
    await assert.rejects(edit.queue({ key: "P-1", op: "replace", selector: "h1" }), /needs html/);
    await edit.queue({ key: "P-1", op: "delete", selector: "pre" });
    await edit.queue({ key: "P-1", op: "text", selector: "h1", text: "새 제목" });
    await edit.queue({ key: "P-1", op: "append", jq: '.tag == "ul"', html: "<li><p>셋</p></li>" });
    await edit.queue({ key: "P-1", op: "append", jq: '.tag == "nothing"', html: "<li/>" }).catch(() => undefined); // matches nothing: not staged
    assert.match(edit.status(), /#1 {2}P-1 {2}delete {2}pre[\s\S]*#2 {2}P-1 {2}text[\s\S]*#3 {2}P-1 {2}append/);
    card = html.replace("제목</h1>", "남이 바꾼 제목</h1>"); // someone else edits the staged heading
    const refused = await edit.apply().catch((e: Error) => e.message);
    assert.match(refused, /큐에 담을 때와 내용이 다릅니다/);
    assert.equal(writes().length, 0, "drift must write nothing");
    const token = /token=([0-9a-f]{8})/.exec(refused)?.[1] as string;
    assert.ok(token);
    await assert.rejects(edit.apply("deadbeef"), /맞지 않습니다/);
    assert.equal(writes().length, 0);
    assert.equal(driftToken([{ key: "P-1", ptr: "/1", now: '<h1 data-local-id="a2">남이 바꾼 제목</h1>' }]), token);
    assert.match(await edit.apply(token), /P-1 반영 완료[\s\S]*3건 적용/);
    assert.equal(writes().length, 1, "one write per card, however many entries");
    assert.deepEqual(writes()[0]?.args, {
      issueIdOrKey: "P-1",
      fields: { description: html.replace('<pre data-local-id="a5"><code class="language-python">x = 1\n</code></pre>', "").replace("제목</h1>", "새 제목</h1>").replace("</p></li></ul>", "</p></li><li><p>셋</p></li></ul>") },
      contentFormat: "html",
    });
    assert.equal(edit.status(), "큐가 비어 있습니다.");

    // a css-selected replace on the description sends exactly the expected HTML with contentFormat html
    card = html;
    await edit.queue({ key: "P-1", op: "replace", selector: "h1", html: '<h1 data-local-id="a2">바뀐 제목</h1>' });
    assert.match(await edit.apply(), /P-1 반영 완료[\s\S]*1건 적용/);
    assert.equal(writes().length, 2);
    assert.deepEqual(writes()[1], { name: "editJiraIssue", args: { issueIdOrKey: "P-1", fields: { description: html.replace("제목</h1>", "바뀐 제목</h1>") }, contentFormat: "html" } });
    await edit.queue({ key: "P-1", op: "delete", selector: "hr" });
    assert.match(edit.drop(1, false), /버렸습니다/);
    assert.equal(edit.status(), "큐가 비어 있습니다.");

    // each thread has its own staged queue: another thread's status, drop and apply never see it
    await edit.queue({ key: "P-1", op: "delete", selector: "hr" }, "t-a");
    assert.equal(edit.status("t-b"), "큐가 비어 있습니다.");
    assert.equal(edit.drop(undefined, true, "t-b"), "0건을 버렸습니다.");
    assert.equal(await edit.apply(undefined, "t-b"), "큐가 비어 있습니다.");
    assert.match(edit.status("t-a"), /#1 {2}P-1 {2}delete {2}hr/);
    assert.match(edit.drop(undefined, true, "t-a"), /1건을 버렸습니다/);
    // the old single-array file belongs to holder ""
    const legacyFile = join(tmp, "jira-edit", "legacy.json");
    await writeFile(legacyFile, JSON.stringify([{ key: "P-9", selector: "hr", mode: "css", op: "delete", content: null, all: false, pointers: ["/0"], snapshots: ["<hr>"] }]));
    const legacy = new JiraEdit({ mcp, queueFile: legacyFile });
    assert.match(legacy.status(), /P-9/);
    assert.equal(legacy.status("t-a"), "큐가 비어 있습니다.");
  }
  passed = true;
} finally {
  await finish(passed);
}
