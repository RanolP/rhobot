// Checks: what the tools of the catalog do with their arguments. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import type { AgentTools } from "../../src/threads/agent-thread.ts";
import { toolCatalog } from "../../src/threads/tools.ts";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  // recall is offered with a thread and searches that thread unless all_threads.
  {
    const { Transcript } = await import("../../src/memory/transcript.ts");
    const transcript = new Transcript(join(tmp, "recall-transcripts"));
    transcript.record("said", "in", { id: "r1", type: "stdin", source: "Console", payload: "배포 키워드 기억해", createdAt: "2026-01-01T00:00:00.000Z" });
    const recall = toolCatalog({ tools: {} as AgentTools, deps: { transcript }, threadId: "zz" }).find((t) => t.name === "recall");
    assert.ok(recall);
    assert.deepEqual(await recall.run({ query: "배포" }), []);
    assert.equal((await recall.run({ query: "배포", all_threads: true }) as unknown[]).length, 1);
  }
  {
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
  // w3. Regression caught: a read-only turn (drive.prepare) can still send, write Jira or deploy, or its tool list changes (prompt cache).
  {
    const { toolCatalog, OUTWARD_TOOLS } = await import("../../src/threads/tools.ts");
    const mem = new (await import("../../src/memory/okf.ts")).OkfMemory(join(tmp, "readonly-mem"));
    let sent = 0;
    const tools = { sendMessage: async () => { sent++; return undefined; } } as unknown as AgentTools;
    const open = toolCatalog({ tools, deps: { memory: mem } });
    const shut = toolCatalog({ tools: { ...tools, readOnly: "asleep" }, deps: { memory: mem } });
    assert.deepEqual(shut.map((t) => t.name), open.map((t) => t.name));
    for (const name of ["send_message", "self_deploy", "jira_move", "tts_batch"]) assert.ok(OUTWARD_TOOLS.has(name), name);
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

  // The drive tools are offered with a drive and a thread.
  {
    const names = toolCatalog({ tools: {} as AgentTools, deps: { drive: {} as never }, threadId: "t9" }).map((t) => t.name);
    for (const n of ["agenda_add", "agenda_assess", "agenda_list", "agenda_close", "initiative_gate", "initiative_log", "initiative_feedback", "drive_status"]) assert.ok(names.includes(n), n);
  }
  // react's message id: its JSON schema is a plain string so the tool client never parses a Discord snowflake into an
  // unsafe integer; Telegram ids still arrive as numbers.
  {
    const { z } = await import("zod");
    const reacted: unknown[] = [];
    const tools = { react: async (id: unknown) => void reacted.push(id) } as unknown as AgentTools;
    const react = toolCatalog({ tools, deps: {} }).find((t) => t.name === "react");
    assert.ok(react, "react is offered");
    for (const io of ["input", "output"] as const) {
      const json = z.toJSONSchema(z.object(react.shape), { io }) as { properties: Record<string, { type?: string }> };
      assert.equal(json.properties["message_id"]?.type, "string", `react message_id is a plain string in ${io} schema`);
    }
    await react.run({ message_id: "1583130391517077524", emoji: "👌" });
    await react.run({ message_id: "4521", emoji: "👌" });
    await react.run({ message_id: 4521, emoji: "👌" });
    assert.deepEqual(reacted, ["1583130391517077524", 4521, 4521]);
  }
  passed = true;
} finally {
  await finish(passed);
}
