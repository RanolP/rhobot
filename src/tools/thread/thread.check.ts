// Checks: the tools every thread has (schedule, browser_*, react, send_*, exit, split_thread). Run alone: node src/tools/thread/thread.check.ts.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { finish, tmp } from "../../../scripts/check-light.ts";
import type { AgentTools } from "../../threads/agent-thread.ts";
import { coreTools, type ThreadHost } from "./index.ts";

/** A host that has nothing: a tool that reaches for more than its check gives it fails there. */
const host = (has: Partial<ThreadHost> = {}): ThreadHost => {
  const none = (what: string) => () => { throw new Error(`the check gave no ${what}`); };
  return { projectDue: () => undefined, codeTasks: () => [], lint: () => {}, nextCron: none("cron"), dataDir: none("folder"), browser: none("browser"), ego: none("ego"), hls: none("video cutter"), ...has };
};

let passed = false;
try {
  // w2d. Regression caught: one schedule tool for seven actions adds a reminder when it should cancel, or cancels in another thread.
  {
    const did: unknown[] = [];
    const note = (name: string, value: unknown) => (...args: unknown[]) => { did.push([name, ...args]); return value; };
    const tools = { schedule: note("add", { id: "s1" }), listSchedules: note("list", []), cancelSchedule: note("cancel", true), runSchedule: note("run", true), pauseSchedule: note("pause", true), reportSchedule: note("report", true) } as unknown as AgentTools;
    const catalog = coreTools(tools, host());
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
    const hub: Record<string, unknown> = {};
    const did: unknown[] = [];
    const stubs = ["open", "setView", "navigate", "snapshot", "text", "click", "type", "console", "origin", "screenshot"];
    for (const name of stubs) hub[name] = (...args: unknown[]) => { if (name !== "origin") did.push([name, ...args]); return name === "console" ? ["boom"] : name === "origin" ? "http://x" : Promise.resolve("AA"); };
    {
      const catalog = coreTools({ handoff: () => {} } as unknown as AgentTools, host({ threadId: "b1", browser: async () => ({ browserHub: hub, pageContent: (origin: string, text: string) => `PAGE_CONTENT ${origin}\n${text}` }) as never }));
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
    }
  }

  // react's message id: its JSON schema is a plain string so the tool client never parses a Discord snowflake into an
  // unsafe integer; Telegram ids still arrive as numbers.
  {
    const { z } = await import("zod");
    const reacted: unknown[] = [];
    const tools = { react: async (id: unknown) => void reacted.push(id) } as unknown as AgentTools;
    const react = coreTools(tools, host()).find((t) => t.name === "react");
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
    const streamed: string[] = [];
    const own = join(tmp, "sent");
    const kept = host({ dataDir: () => own, hls: async () => ({ makeStream: async (path: string) => { streamed.push(path); return undefined; } }) });
    const sendFile = async (args: object) => coreTools(tools, kept).find((t) => t.name === "send_file")!.run(args);
    const bytes = Buffer.from([0x4d, 0x54, 0x90, 0xff, 0x2f, 0x00]);
    mkdirSync(own, { recursive: true });
    {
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
      assert.deepEqual(streamed, [sent[1]!.path]);
      const secret = join(homedir(), ".ssh", "id_none");
      await assert.rejects(sendFile({ path: secret }), /credential store/);
      assert.equal(sent.length, 2);
    }
  }

  // A thread that owes its project's note a line, or that the user must still answer, does not end; confirm settles only the first.
  {
    let exits = 0;
    const exit = (due: string | undefined, asks: string[] = []) => coreTools({ exit: () => { exits++; }, asks: () => asks } as unknown as AgentTools, host({ projectDue: () => due })).find((t) => t.name === "exit")!;
    assert.throws(() => exit("projects/a/index.md is behind").run({}), /projects\/a\/index\.md/);
    assert.throws(() => exit(undefined, ["a question"]).run({ confirm: true }), /a question/);
    assert.equal(exits, 0);
    exit("projects/a/index.md is behind").run({ confirm: true });
    exit(undefined).run({});
    assert.equal(exits, 2);
  }

  // Regression caught: send_message refuses a Discord message id (a string past 2^53) as reply_to, or rounds it.
  {
    const { z } = await import("zod");
    const [got, linted]: [unknown[], unknown[]] = [[], []];
    const tools = { markdown: true, sendMessage: async (_text: string, replyTo?: number | string) => { got.push(replyTo); return { messageIds: [7] }; } } as unknown as AgentTools;
    const send = coreTools(tools, host({ lint: (...a) => { linted.push(a); if (a[0] === "bad") throw new Error("lint"); } })).find((t) => t.name === "send_message")!;
    const id = "1582231310515044426";
    for (const reply_to of [id, 603, undefined]) {
      const parsed = z.object(send.shape).safeParse({ text: "hi", ...(reply_to === undefined ? {} : { reply_to }) });
      assert.ok(parsed.success, `reply_to ${String(reply_to)}`);
      assert.equal(await send.run(parsed.data), "Message sent. messageId: 7");
    }
    await assert.rejects(async () => send.run({ text: "bad" }), /lint/);
    assert.deepEqual(got, [id, 603, undefined]);
    assert.deepEqual(linted.at(-1), ["bad", true]);
  }

  // A child thread takes only this thread's code tasks and schedules that can fire.
  {
    const split: unknown[][] = [];
    const tools = { splitThread: (...a: unknown[]) => { split.push(a); } } as unknown as AgentTools;
    const run = (args: object) => coreTools(tools, host({ codeTasks: () => ["c1"], nextCron: (cron) => { if (cron === "bad") throw new Error("cron"); return 1; } })).find((t) => t.name === "split_thread")!.run({ title: "t", brief: "b", ...args });
    assert.throws(() => run({ code_tasks: ["c1", "c2"] }), /not this thread's: c2 /);
    assert.throws(() => run({ schedules: [{ cron: "bad", text: "x" }] }), /not a valid cron/);
    assert.throws(() => run({ schedules: [{ cron: "0 9 * * 1", in: "5m", text: "x" }] }), /exactly one/);
    assert.deepEqual(split, []);
    const schedules = [{ cron: "0 9 * * 1", text: "x" }];
    assert.match(String(run({ code_tasks: ["c1"], schedules })), /with 1 schedule/);
    assert.deepEqual(split, [["t", "b", false, schedules, ["c1"]]]);
  }
  passed = true;
} finally {
  await finish(passed);
}
