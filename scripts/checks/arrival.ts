// Checks: a message is taken once, and its source is told so only when it is on disk. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { keepIn } from "../../src/durable/kept.ts";
import { createDiscordDm } from "../../src/interfaces/discord-dm.ts";
import type { Submit } from "../../src/interfaces/interface.ts";
import { createSlack } from "../../src/interfaces/slack.ts";
import { createTelegramDm } from "../../src/interfaces/telegram-dm.ts";
import type { Event } from "../../src/orchestrator/event.ts";
import { Orchestrator } from "../../src/orchestrator/orchestrator.ts";
import { createIntake, HandedOver } from "../../src/requests/intake.ts";
import { Requests } from "../../src/requests/requests.ts";
import { ScriptedRouter } from "../../src/router/scripted.ts";
import { DiscordLine, type NumberedFrame } from "../../src/supervisor/discord-line.ts";
import type { NeutralTool } from "../../src/threads/tool-def.ts";
import { touching } from "../../src/threads/touches.ts";
import { finish, tmp, until } from "../check-light.ts";

type Json = Record<string, unknown>;
/** Where the process dies on a message: as it came in, or once it was on disk and before the source heard. */
type Cut = "received" | "written" | undefined;

/** One rhobot process on a data directory. It is dead once cut: what it had not written is gone, and its source hears nothing more. */
function processOn(dir: string, cut?: Cut) {
  const got: Event[] = [];
  const log: string[] = [];
  const threadHandler = { name: "AgentThread", receive: async (event: Event) => void got.push(...(event.type === "batch" ? (event.payload as { events: Event[] }).events : [event])) };
  const orchestrator = new Orchestrator({ router: new ScriptedRouter(() => "새 스레드"), interfaces: () => [], builtinInterfaces: [], threadHandler, unspecifiedFile: join(dir, "unspecified.jsonl"), dataDir: dir, log: (m) => void log.push(m) });
  const requests = new Requests(join(dir, "requests.jsonl"), (m) => void log.push(m));
  const intake = createIntake(orchestrator, requests);
  let dead = false;
  const submit: Submit = (source, input) => {
    if (dead || cut === "received") dead = true;
    const kept = dead ? undefined : intake.submit(source, input);
    if (cut === "written") dead = true;
    if (dead) throw new Error("killed");
    return kept;
  };
  /** What became of it all: the events its threads got. */
  const finished = async () => {
    orchestrator.start();
    await orchestrator.idle();
    await orchestrator.stop();
    return got;
  };
  return { orchestrator, requests, intake, submit, finished, keep: keepIn(dir), log, isDead: () => dead };
}
type Process = ReturnType<typeof processOn>;
const texts = (events: Event[]) => events.map((e) => (e.payload as { text: string }).text.trim());
const folder = (name: string) => join(tmp, name);

const [realFetch, realSocket] = [globalThis.fetch, globalThis.WebSocket];
let passed = false;
try {
  // Telegram: what the last poll's offset does not cover comes again.
  const chat = (n: number, text: string, more: Json = {}) => ({ update_id: 500 + n, message: { message_id: n, chat: { id: 7 }, from: { id: 7 }, text, ...more } });
  const telegram = async (at: Process, dir: string, updates: Json[], token = "42:SECRET") => {
    const api = (async (url: unknown, init?: { body?: unknown }) => {
      const { offset } = JSON.parse(String(init?.body ?? "{}")) as { offset: number };
      return new Response(JSON.stringify({ ok: true, result: String(url).endsWith("/getUpdates") ? updates.filter((u) => (u["update_id"] as number) >= offset) : {} }));
    }) as typeof fetch;
    const dm = createTelegramDm({ token, allowedUserIds: [7], stateFile: join(dir, "telegram.json"), keep: at.keep, fetch: api, log: () => {} });
    await dm.pollOnce(at.submit).catch((error: Error) => assert.equal(error.message, "killed"));
  };

  // Slack: an envelope stays open until it is acknowledged.
  let slackOpen: { envelope_id: string; type: string; payload: Json }[] = [];
  let push: ((envelope: Json) => void) | undefined;
  const slack = async (at: Process, quiet = { solo: 0, group: 0, max: 0 }) => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true, url: "wss://x.test/", user_id: "UBOT", messages: [] }))) as typeof fetch;
    globalThis.WebSocket = class {
      addEventListener(type: string, fn: (msg: { data: string }) => void) {
        if (type === "message") push = (envelope) => fn({ data: JSON.stringify(envelope) });
      }
      send(text: string) {
        const { envelope_id } = JSON.parse(text) as { envelope_id: string };
        if (!at.isDead()) slackOpen = slackOpen.filter((e) => e.envelope_id !== envelope_id);
      }
      close() {}
    } as unknown as typeof WebSocket;
    const bot = createSlack({ botToken: "t", appToken: "a", ownerId: "U1", keep: at.keep, log: () => {}, quiet });
    await bot.start(at.submit);
    for (const envelope of slackOpen) push?.(envelope);
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
    return bot;
  };
  const said = (event: Json) => ({ envelope_id: randomUUID(), type: "events_api", payload: { event: { type: "message", user: "U1", channel: "D1", channel_type: "im", ...event } } });

  // Discord: the supervisor holds a dispatch until the process says it is on disk.
  let position: number | null = null;
  const line = new DiscordLine(() => (position = line.position("s", 99)));
  const dm = (id: string, content: string) => ({ id, content, channel_id: "5", author: { id: "9" } });
  const discord = async (at: Process) => {
    globalThis.fetch = (async (url: unknown) => new Response(JSON.stringify(String(url).endsWith("/@me") ? { owner: { id: "9" } } : []))) as typeof fetch;
    const bot = createDiscordDm({ token: "t", external: true, keep: at.keep, log: () => {} });
    await bot.start(at.submit);
    const taken: Promise<void>[] = [];
    const taker = { stores: true, send: ({ t, d, n }: NumberedFrame) => (taken.push(bot.dispatch(t, d).then(() => line.stored(n), (error: Error) => assert.equal(error.message, "killed"))), true) };
    line.open(taker);
    await Promise.all(taken);
    line.close(taker);
  };
  const dispatched = (seq: number, d: Json, t = "MESSAGE_CREATE") => line.hold("s", seq)({ type: "discord", t, d });

  // Regression caught: a message whose process died before it was on disk is lost, or one that was on disk is worked on again
  // when its source, which never heard, hands it over a second time.
  for (const cut of ["received", "written", undefined] as Cut[]) {
    const dir = folder(`cut-${cut}`);
    const first = processOn(dir, cut);
    await telegram(first, dir, [chat(1, "telegram")]);
    let next = processOn(dir);
    await telegram(next, dir, [chat(1, "telegram"), chat(2, "telegram later")]);

    slackOpen = [said({ ts: "10.000100", text: "slack" })];
    const second = processOn(dir, cut);
    (await slack(second)).stop();
    assert.equal(slackOpen.length, cut === undefined ? 0 : 1, "an envelope acknowledged before what it says was kept");
    next = processOn(dir);
    (await slack(next)).stop();
    assert.equal(slackOpen.length, 0);

    dispatched(3, dm("100", "discord"));
    await discord(processOn(dir, cut));
    assert.equal(line.position("s", 3), cut === undefined ? 3 : 2, "a place saved past a message that is not kept");
    next = processOn(dir);
    await discord(next);
    assert.equal(line.position("s", 3), 3);
    assert.equal(position, 99);
    assert.deepEqual(texts(await next.finished()), ["telegram", "telegram later", "slack", "discord"]);
  }

  // Regression caught: the talk of a channel is lost, or answered twice, when its process dies between reading it and forgetting it.
  for (const cut of ["received", "written"] as Cut[]) {
    const dir = folder(`talk-${cut}`);
    const mention = (ts: string, text: string) => said({ type: "app_mention", ts, text: `<@UBOT> ${text}`, channel: "C1", channel_type: "channel", thread_ts: "1.0" });
    slackOpen = [mention("20.000100", "하나"), mention("20.000200", "둘")];
    const first = processOn(dir, cut);
    const bot = await slack(first);
    await until(() => first.isDead(), "the talk to be handed on");
    bot.stop();
    assert.equal(slackOpen.length, 0, "a channel's message is kept with its talk, so Slack may hear at once");
    // More is said before the next process reads: it is another reading, not part of the one that may have been answered.
    slackOpen = [mention("20.000300", "셋")];
    const next = processOn(dir);
    const again = await slack(next);
    await until(() => next.orchestrator.known("slack:C1:20000300") !== undefined, "the talk to be read again");
    again.stop();
    assert.deepEqual(texts(await next.finished()), ["둘", "셋"]);
  }

  // Regression caught: two different things are taken for one, and the second is never worked on.
  {
    const dir = folder("alike");
    const at = processOn(dir);
    await telegram(at, dir, [chat(1, "ok"), chat(2, "ok")]);
    // Another bot counts its messages from the start again.
    await telegram(at, folder("alike-other"), [chat(1, "ok")], "43:SECRET");
    // The same words again, an edit (which is no message), and one block pressed twice.
    const press = (action_ts: string) => ({ envelope_id: randomUUID(), type: "interactive", payload: { type: "block_actions", user: { id: "U1" }, channel: { id: "D1" }, message: { ts: "30.1" }, actions: [{ action_id: "pick", value: "a", action_ts }] } });
    slackOpen = [said({ ts: "30.000100", text: "ok" }), said({ ts: "30.000200", text: "ok" }), said({ ts: "30.000300", subtype: "message_changed", message: { ts: "30.000100", text: "changed" } }), press("31.1"), press("31.2")];
    (await slack(at)).stop();
    dispatched(4, dm("200", "ok"));
    dispatched(5, dm("201", "ok"));
    await discord(at);
    // What a source gives no id is new each time.
    at.submit("Console", { type: "stdin", payload: { text: "ok" } });
    at.submit("Console", { type: "stdin", payload: { text: "ok" } });
    // A source that goes around the intake is held to the same, also when the store is gone.
    for (const [id, broken] of [["rss:1", false], ["rss:2", true]] as const) {
      if (broken) at.orchestrator.touch(...([null, "tool", ["x"]] as unknown as Parameters<Orchestrator["touch"]>));
      const first = at.orchestrator.submit("Rss", { id, type: "item", payload: { text: "ok" } });
      assert.deepEqual(at.orchestrator.submit("Rss", { id, type: "item", payload: { text: "ok" } }), first);
    }
    assert.ok(at.log.some((m) => m.includes("journals alone")));
    assert.throws(() => at.orchestrator.submit("Rss", { id: "rss:1.2", type: "item" }), /"\."/);
    const got = await at.finished();
    assert.equal(got.length, 13);
    assert.equal(new Set(got.map((e) => e.id)).size, 13);
    assert.ok(got.every((e) => !e.id.includes("SECRET")));
  }

  // Regression caught: an answer is lost when its process dies between the request and the event; or it is told to have reached no one.
  {
    const dir = folder("answers");
    const asking = processOn(dir);
    const { id: threadId } = await asking.orchestrator.openThread({ interface: "Console" }, undefined);
    const { id } = asking.requests.open(threadId, "decision", "?", ["a", "b"]);
    const press = { id: "discord:press:1", type: "user.decision", payload: { requestId: id, choice: "b" } };
    // Accepted, and cut off before it was kept: the request still asks.
    const steps = createIntake(asking.orchestrator, asking.requests, () => { throw new Error("killed"); });
    assert.throws(() => steps.submit("DiscordDM", press), /killed/);
    const kept = processOn(dir);
    assert.equal(kept.requests.all().length, 1);
    const event = kept.submit("DiscordDM", press) as Event;
    assert.deepEqual([event.id, event.threadId, kept.requests.all().length], ["discord:press:1", threadId, 0]);
    assert.deepEqual(kept.submit("DiscordDM", press), event);
    assert.equal(kept.submit("DiscordDM", { ...press, id: "discord:press:2" }), false);
    assert.equal(processOn(dir).requests.all().length, 0);
    // Regression caught: a process that has handed over takes one more message, which the next one, already reading, never sees.
    kept.intake.close();
    assert.throws(() => kept.submit("Console", { type: "stdin" }), HandedOver);
  }

  // Regression caught: a child from before answers nothing, so its messages wait for good and the next child gets all of them again.
  {
    const sent: number[] = [];
    const old = new DiscordLine(() => {});
    const hand = old.hold("s", 7);
    old.open({ stores: false, send: ({ n }) => sent.push(n) > 0 });
    assert.equal(old.position("s", 8), 6);
    hand({ type: "discord", t: "MESSAGE_CREATE", d: {} });
    old.open({ stores: false, send: ({ n }) => sent.push(n) > 0 });
    assert.deepEqual([sent, old.position("s", 8)], [[1], 8]);
  }

  // Regression caught: a tool that shows another thread's words, or a note, leaves no trace of it on the thread that saw them.
  {
    // A tool's call and what it showed, by name; what a filter took out of the result was not read.
    const touched: string[] = [];
    const tool = (name: string, result: unknown): NeutralTool => ({ name, description: "", shape: {}, run: () => result });
    const run = async (t: NeutralTool, args: unknown) => (await touching([t], "me", (_id, kind, names) => void touched.push(`${kind} ${names.join(",")}`), (ref) => (ref === "uuid" ? "a.md" : ref))[0]!.run(args), touched.splice(0));
    assert.deepEqual(await run(tool("web_read", "text"), { url: "https://x.test/secret" }), ["tool web_read"]);
    assert.deepEqual(await run(tool("recall", [{ threadId: "me" }, { threadId: "other" }]), { query: "q" }), ["tool recall", "thread other"]);
    assert.deepEqual(await run(tool("recall", [{ path: "b.md" }]), { source: "memory", query: "q" }), ["tool recall", "note b.md"]);
    assert.deepEqual(await run(tool("recall", "text"), { source: "memory", path: "uuid" }), ["tool recall", "note a.md"]);
    assert.deepEqual(await run(tool("recall", { error: "personal" }), { source: "memory", path: "money.md" }), ["tool recall"]);
  }
  passed = true;
} finally {
  globalThis.fetch = realFetch;
  globalThis.WebSocket = realSocket;
  await finish(passed);
}
