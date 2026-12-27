// Checks: the memory as the agent's tools give it (the memory itself: memory.ts). Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { OkfMemory } from "../../src/memory/okf.ts";
import type { AgentTools } from "../../src/threads/agent-thread.ts";
import { toolCatalog, workRecall } from "../../src/threads/tools.ts";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  const names = (memory: OkfMemory, work = false) => toolCatalog({ tools: (work ? { work } : {}) as AgentTools, deps: { memory } }).map((t) => t.name);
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
    for (const name of ["memory_move", "memory_rank_eval"]) assert.deepEqual([names(mem).includes(name), names(mem, true).includes(name)], [true, false], name);
  }
  passed = true;
} finally {
  await finish(passed);
}
