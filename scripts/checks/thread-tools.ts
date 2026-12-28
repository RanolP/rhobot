// Checks: the tools every thread has (schedule, browser_*, react, exit). Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentTools } from "../../src/threads/agent-thread.ts";
import { coreTools } from "../../src/threads/thread-tools.ts";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  // w2d. Regression caught: one schedule tool for seven actions adds a reminder when it should cancel, or cancels in another thread.
  {
    const did: unknown[] = [];
    const note = (name: string, value: unknown) => (...args: unknown[]) => { did.push([name, ...args]); return value; };
    const tools = { schedule: note("add", { id: "s1" }), listSchedules: note("list", []), cancelSchedule: note("cancel", true), runSchedule: note("run", true), pauseSchedule: note("pause", true), reportSchedule: note("report", true) } as unknown as AgentTools;
    const catalog = coreTools(tools);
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

  // w2f. Regression caught: browser_open opens a new tab for a resize, or browser_act clicks when it was told to clear an input.
  {
    const { browserHub } = await import("../../src/browser/hub.ts");
    const hub = browserHub as unknown as Record<string, unknown>;
    const did: unknown[] = [];
    const stubs = ["open", "setView", "navigate", "snapshot", "text", "click", "type", "console", "origin", "screenshot"];
    for (const name of stubs) hub[name] = (...args: unknown[]) => { if (name !== "origin") did.push([name, ...args]); return name === "console" ? ["boom"] : name === "origin" ? "http://x" : Promise.resolve("AA"); };
    try {
      const catalog = coreTools({ handoff: () => {} } as unknown as AgentTools, undefined, "b1");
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

  // react's message id: its JSON schema is a plain string so the tool client never parses a Discord snowflake into an
  // unsafe integer; Telegram ids still arrive as numbers.
  {
    const { z } = await import("zod");
    const reacted: unknown[] = [];
    const tools = { react: async (id: unknown) => void reacted.push(id) } as unknown as AgentTools;
    const react = coreTools(tools).find((t) => t.name === "react");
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

  // send_file: bytes that are not UTF-8 (a MIDI file) reach the user unchanged; a name with a folder in it is refused; and
  // what was sent stays as it was sent, under its name, though the original is written over and then deleted.
  {
    const sent: { path?: string; fileName?: string }[] = [];
    const tools = { handoff: () => {}, sendMessage: () => {}, requestDecision: () => {}, sendFile: (f: { path?: string; fileName?: string }) => { sent.push(f); return {}; } } as unknown as AgentTools;
    const sendFile = async (args: object) => coreTools(tools).find((t) => t.name === "send_file")!.run(args);
    const bytes = Buffer.from([0x4d, 0x54, 0x90, 0xff, 0x2f, 0x00]);
    const [home, own] = [process.env["HOME"], join(tmp, "sent")];
    mkdirSync(own, { recursive: true });
    process.env["HOME"] = own;
    try {
      await sendFile({ content_base64: bytes.toString("base64"), file_name: "a.mid" });
      assert.equal(sent[0]?.fileName, "a.mid");
      assert.deepEqual(readFileSync(sent[0]!.path!), bytes);
      await assert.rejects(sendFile({ content_base64: "AAAA", file_name: "../a.mid" }), /file_name/);
      await assert.rejects(sendFile({ content_base64: "not base64!", file_name: "a.mid" }), /base64/);
      assert.equal(sent.length, 1);
      const film = join(own, "film.mp4");
      writeFileSync(film, "first");
      await sendFile({ path: film });
      writeFileSync(film, "second");
      rmSync(film);
      assert.equal(readFileSync(sent[1]!.path!, "utf8"), "first");
      assert.ok(sent[1]!.path!.endsWith("/film.mp4"));
    } finally {
      process.env["HOME"] = home;
    }
  }

  // w3a. A project outlives its threads: only a tagged project note under projects/ is one, its next step is the first thing
  // not yet done under 다음, and a thread it links cannot end without being told what it owes the note (one that is done asks nothing).
  {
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
    const exit = (threadId: string) => coreTools({ exit: () => { exits++; } } as unknown as AgentTools, mem, threadId).find((t) => t.name === "exit")!;
    await assert.rejects(async () => exit("t1").run({}), /projects\/a\/index\.md/);
    assert.equal(exits, 0);
    await exit("t1").run({ confirm: true });
    for (const id of ["t2", "t3"]) await exit(id).run({});
    assert.equal(exits, 3);
  }
  passed = true;
} finally {
  await finish(passed);
}
