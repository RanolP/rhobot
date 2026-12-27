// Checks: the tools that do several things by an action or a missing argument (schedule, x_bookmarks, remote_task, browser_*), and image_edit.
// Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentTools } from "../../src/threads/agent-thread.ts";
import { toolCatalog } from "../../src/threads/tools.ts";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  // image_edit shows its result. Regression caught: only a temp path comes back (agents cannot Read there, so a cut that misses
  // the face is sent unseen).
  if (process.platform === "darwin") {
    const { toolResult } = await import("../../src/threads/tool-result.ts");
    const source = join(tmp, "dot.gif");
    writeFileSync(source, Buffer.from("R0lGODdhAQABAIAAAP8AAAAAACwAAAAAAQABAAACAkQBADs=", "base64"));
    const edit = toolCatalog({ tools: {} as AgentTools, deps: {} }).find((t) => t.name === "image_edit")!;
    const { content, isError } = await toolResult(() => edit.run({ source }));
    assert.equal(isError, undefined, JSON.stringify(content));
    const [text, image] = content;
    assert.ok(text?.type === "text" && image?.type === "image" && image.mimeType === "image/png");
    // The source is no PNG: sips tells its size.
    const { path, ...sizes } = JSON.parse(text.text) as { path: string };
    assert.deepEqual(sizes, { source: { width: 1, height: 1 }, result: { width: 1, height: 1 } });
    assert.equal(image.data, readFileSync(path).toString("base64"));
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
  passed = true;
} finally {
  await finish(passed);
}
