// Checks: what the memory's tools ask of the stores and refuse (on the real stores: scripts/checks/memory-tools.ts). Run alone: node src/tools/memory/memory.check.ts.
import assert from "node:assert/strict";
import { finish } from "../../../scripts/check-light.ts";
import { memoryCatalog, type MemoryHost, workRecall, workShareTool } from "./index.ts";

let passed = false;
try {
  const calls: unknown[][] = [];
  /** A store that notes each call and answers with its name. */
  const store = <T>(own: object = {}): T => new Proxy(own, { get: (o, name) => Reflect.get(o, name) ?? ((...a: unknown[]) => { calls.push([name, ...a]); return name; }) }) as T;
  const host = (has: Partial<MemoryHost> = {}): MemoryHost => ({
    listThreads: (() => "threads") as never,
    gate: (tools) => tools,
    written: (path) => { calls.push(["written", path]); },
    form: { MEMORY_BASES: ["observed", "told", "inferred"], SKILL_MAX: 10 as never,skillTooBig: (size) => `too big: ${size}` },
    times: { WHEN_FORMAT: "FORMS" as never,parseWhen: (text) => (text === "noon" ? { at: { at: 1 } } : undefined), formatWhen: () => "12:00" },
    rank: async () => ({ evaluate: (log: unknown) => ({ log }), coverage: () => "covered" }) as never,
    ...has,
  });
  const tool = (name: string, has: Partial<MemoryHost>) => {
    const { shared, recall } = memoryCatalog(host(has));
    return [...shared, ...recall].find((t) => t.name === name)!;
  };
  const memory = () => store<NonNullable<MemoryHost["memory"]>>({ version: () => undefined, current: (path: string) => path, write: (path: string, ...rest: unknown[]) => { calls.push(["write", path, ...rest]); return { path, uuid: "u1" }; }, blockCheck: (run: () => unknown) => { calls.push(["dry"]); run(); } });

  // Regression caught: the blocks, skills or corrections could not be written, since their tools were not offered.
  {
    const { shared, recall } = memoryCatalog(host({ memory: memory() }));
    assert.deepEqual(shared.map((t) => t.name), ["memory_write", "memory_patch", "memory_delete", "memory_move", "memory_rank_eval", "memory_block_append", "memory_block_replace", "memory_block_rethink", "skill_read", "skill_write", "skill_patch", "skill_stats", "correction_log", "correction_resolve", "correction_stats"]);
    assert.deepEqual(recall.map((t) => t.name), ["recall"]);
    assert.deepEqual(memoryCatalog(host()), { shared: [], recall: [] });
    assert.deepEqual(memoryCatalog(host({ logs: () => "" })).shared, []);
  }

  // The memory's tools are offered as the gate returns them, and a write it holds back can be tried without landing.
  {
    let dryRun: Parameters<MemoryHost["gate"]>[1] | undefined;
    const { shared } = memoryCatalog(host({ memory: memory(), gate: (tools, dry) => { dryRun = dry; return tools.slice(0, 1); } }));
    assert.deepEqual(shared.map((t) => t.name), ["memory_write"]);
    calls.length = 0;
    dryRun!("memory_block_append", { label: "l", content: "c" });
    dryRun!("memory_block_replace", { label: "l", old_content: "o", new_content: "" });
    dryRun!("memory_block_rethink", { label: "l", new_value: "v", limit: 9 });
    dryRun!("skill_patch", { name: "s", old_text: "o", new_text: "n" });
    dryRun!("skill_write", { body: "x".repeat(10) });
    assert.deepEqual(calls.splice(0), [["dry"], ["blockAppend", "l", "c"], ["dry"], ["blockReplace", "l", "o", ""], ["dry"], ["blockRethink", "l", "v", { limit: 9 }], ["skillPatch", "s", "o", "n", undefined, true]]);
    assert.throws(() => dryRun!("skill_write", { body: "x".repeat(11) }), /too big: 11/);
  }

  // A note written whole is told of, one edited in part is not; only a to-do has a time, in a form that is known.
  {
    const mem = memory();
    const write = (args: object) => tool("memory_write", { memory: mem }).run({ type: "note", body: "b", ...args });
    assert.equal(await write({ path: "todo/a.md", when: "noon", basis: "told" }), "Saved todo/a.md (uuid u1).");
    assert.deepEqual(calls.splice(0), [["write", "todo/a.md", { type: "note", when: "12:00", basis: "told" }, "b"], ["written", "todo/a.md"]]);
    assert.throws(() => write({ path: "notes/a.md", when: "noon" }), /when is for a to-do/);
    assert.throws(() => write({ path: "todo/a.md", when: "later" }), /"later" is not one of FORMS/);
    const patch = (args: object) => tool("memory_patch", { memory: mem }).run({ path: "todo/a.md", ...args });
    assert.equal(await patch({ old_text: "a", new_text: "b", title: "t", when: "" }), "patch");
    assert.deepEqual(calls.splice(0), [["patch", "todo/a.md", "a", "b"], ["retitle", "todo/a.md", "t"], ["setFields", "todo/a.md", { when: undefined }]]);
    assert.throws(() => patch({ old_text: "a" }), /together/);
    assert.throws(() => patch({}), /title or when/);
    assert.deepEqual(calls, []);
    assert.deepEqual(await tool("memory_rank_eval", { memory: mem }).run({}), { log: "accessLog", coverage: "covered" });
    calls.length = 0;
  }

  // recall asks the store that source names, a conversation inside its own thread unless told otherwise.
  {
    const recall = (args: object, has: Partial<MemoryHost> = {}) => tool("recall", { threadId: "t1", memory: memory(), transcript: store(), logs: (q) => JSON.stringify(q), ...has }).run(args);
    assert.equal(await recall({ source: "threads" }), "threads");
    assert.equal(await recall({ source: "log", limit: 9000, query: "error" }), '{"lines":500,"query":"error"}');
    const track = { threadId: "t1" };
    for (const [args, call] of [
      [{ source: "memory", path: "news/" }, ["list", "news/"]],
      [{ source: "memory", path: "a.md" }, ["read", "a.md", track]],
      [{ source: "memory", path: "a.md", around: "7", radius: 1 }, ["readLines", "a.md", { around: 7, radius: 1 }, track]],
      [{ source: "memory", path: "a.md", query: "w", limit: 3 }, ["readLines", "a.md", { query: "w", limit: 3 }, track]],
      [{ source: "memory", query: "w" }, ["search", "w", undefined, track]],
      [{ query: "w" }, ["search", { threadId: "t1", query: "w" }]],
      [{ query: "w", all_threads: true }, ["search", { query: "w" }]],
      [{ thread: "t2", all_threads: true, around: "e1" }, ["search", { threadId: "t2", around: "e1" }]],
    ] as const) {
      await recall(args);
      assert.deepEqual(calls.splice(0), [call]);
    }
    assert.throws(() => recall({ source: "memory" }), /path \(read\) or query/);
    for (const [source, lacks, says] of [["memory", "memory", /no shared memory/], ["log", "logs", /no process log/], ["conversation", "transcript", /no conversation archive/]] as const) assert.throws(() => recall({ source }, { [lacks]: undefined }), says);
  }

  // The work chat reads no personal note, by any name of it, and no other thread's talk; what the user shares goes by its place now.
  {
    const at = { current: (ref: string) => { if (ref === "gone") throw new Error("no note"); return ref === "u1" ? "finance/x.md" : ref; } };
    const fake = { name: "recall", description: "", shape: {}, run: async () => [{ path: "finance/x.md" }, { path: "research/y.md" }] } as never;
    const work = workRecall(fake, { threadId: "w1", memory: at, personal: (path) => path.startsWith("finance/") });
    assert.deepEqual(await work.run({ source: "memory", query: "q" }), [{ path: "research/y.md" }]);
    for (const path of ["finance/x.md", "u1", "finance/"]) assert.match(JSON.stringify(await work.run({ source: "memory", path })), /personal memory/, path);
    for (const args of [{ all_threads: true }, { thread: "other" }]) assert.match(JSON.stringify(await work.run(args)), /only its own conversation/);
    for (const args of [{ thread: "w1" }, { source: "memory", path: "gone" }]) assert.ok(Array.isArray(await work.run(args)));
    const shared: string[] = [];
    assert.deepEqual(await workShareTool(at, (path) => { shared.push(path); }).run({ path: "u1" }), { shared: "finance/x.md" });
    assert.deepEqual(shared, ["finance/x.md"]);
  }
  passed = true;
} finally {
  await finish(passed);
}
