// Checks: the relay's tools that do several things by an action (x_bookmarks, remote_task). Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { relayTools } from "../../src/threads/relay-tools.ts";
import { finish } from "../check-light.ts";

let passed = false;
try {
  // w2e. Regression caught: x_bookmarks spends a Grok Bot run on what the local copy answers free, or mark_removed queues a removal on X.
  {
    const did: unknown[] = [];
    const note = (name: string) => (...args: unknown[]) => { did.push([name, ...args]); return {}; };
    const xSearch = { search: note("search"), bookmarks: note("live"), importBookmarks: note("import"), localBookmarks: note("list"), classifyBookmarks: note("classify"), markRemoved: note("mark"), editBookmarks: note("edit"), queueRemoval: note("queue"), usage: note("usage"), setup: () => "paste me" };
    const catalog = relayTools({ xSearch } as never, "x1");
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
    const { outsideWorkOffenders } = await import("../../src/guard/outbound.ts");
    const did: unknown[] = [];
    const note = (name: string) => (...args: unknown[]) => { did.push([name, ...args]); return {}; };
    const remote = { start: note("start"), send: note("send"), list: note("list") };
    const catalog = relayTools({ remote } as never, "r1");
    assert.deepEqual(catalog.map((t) => t.name).filter((n) => n.startsWith("remote_")), ["remote_task"]);
    const run = async (args: object) => catalog.find((t) => t.name === "remote_task")!.run(args);
    await run({ title: "build", instructions: "run it" });
    await run({ action: "send", id: "s1", text: "also lint" });
    await run({ action: "list" });
    for (const bad of [{ id: "s1", text: "also lint" }, { title: "build" }, { action: "send", id: "s1" }]) await assert.rejects(run(bad), /needs|takes no id/, JSON.stringify(bad));
    assert.deepEqual(did, [["start", "r1", "build", "run it"], ["send", "s1", "also lint"], ["list", "r1"]]);
    assert.equal(outsideWorkOffenders("remote_task", { action: "send", id: "s1", text: "acmecorp login" }, ["acmecorp"]).length, 1);
  }
  passed = true;
} finally {
  await finish(passed);
}
