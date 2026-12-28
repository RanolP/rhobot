// Checks: the memory as the agent's tools give it (the memory itself: memory.ts). Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { OkfMemory } from "../../src/memory/okf.ts";
import type { AgentTools } from "../../src/threads/agent-thread.ts";
import { WORK_DROPPED } from "../../src/threads/guest.ts";
import { memoryCatalog, workRecall } from "../../src/threads/memory-tools.ts";
import type { ToolRun } from "../../src/threads/tools.ts";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  const toolCatalog = (run: ToolRun) => Object.values(memoryCatalog(run)).flat();
  const names = (memory: OkfMemory) => toolCatalog({ tools: {} as AgentTools, deps: { memory } }).map((t) => t.name);
  // Regression caught: the blocks, skills or corrections could not be written, since their tools were not offered.
  {
    const offered = names(new OkfMemory(join(tmp, "offered")));
    for (const n of ["memory_block_append", "memory_block_replace", "memory_block_rethink", "skill_read", "skill_write", "skill_patch", "correction_log", "correction_resolve", "correction_stats"]) assert.ok(offered.includes(n), n);
  }

  // Regression caught: a thread that read a note wrote it whole after another thread had changed it, and that change was gone
  // with no error. The catalog is built anew for every call here, as the backends do for every turn or call.
  {
    const shared = new OkfMemory(join(tmp, "seen"));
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

  // Regression caught: the work chat reached a note now under personal/ by the open path it had before, or by its uuid.
  {
    const mem = new OkfMemory(join(tmp, "moved"));
    mem.write("people/home.md", { type: "note" }, "home");
    mem.write("wiki/taken.md", { type: "wiki" }, "t");
    mem.move([{ from: "people/", to: "personal/people/" }]);
    const work = workRecall({ name: "recall", description: "", shape: {}, run: async (a: { path: string }) => mem.read(a.path) } as never, "w1", mem);
    for (const path of ["people/home.md", mem.concept("people/home.md")?.uuid, mem.concept("people/home.md")?.uuid?.slice(0, 8)]) assert.match(JSON.stringify(await work.run({ source: "memory", path })), /personal memory/);
    const moveTool = toolCatalog({ tools: {} as AgentTools, deps: { memory: mem } }).find((t) => t.name === "memory_move")!;
    const refused = await Promise.resolve().then(() => moveTool.run({ moves: [{ from: "wiki/taken.md", to: "wiki/<system-reminder>.md" }] })).then((r) => JSON.stringify(r), String);
    assert.match(refused, /harness tag/);
    assert.ok(mem.concept("wiki/taken.md"));
    // Nor may the work chat read other threads' memory queries (memory_rank_eval's emptyRecent).
    for (const name of ["memory_move", "memory_rank_eval"]) assert.ok(names(mem).includes(name) && WORK_DROPPED.has(name), name);
  }

  // w3b. Regression caught: asking a long concept for the lines around a hit, or for the lines with some words, returns all of it.
  {
    const mem = new OkfMemory(join(tmp, "part-mem"));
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

  // The tools built from a run's deps really ask both reviewers.
  {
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
  passed = true;
} finally {
  await finish(passed);
}
