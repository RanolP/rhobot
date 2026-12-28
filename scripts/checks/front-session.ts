// Checks: chat messages the router or the main session handles. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { createWebChat } from "../../src/interfaces/web-chat.ts";
import type { Event } from "../../src/orchestrator/event.ts";
import { Orchestrator } from "../../src/orchestrator/orchestrator.ts";
import { ScriptedRouter } from "../../src/router/scripted.ts";
import { finish, logs, tmp, until } from "../check-light.ts";

/** Long enough for whatever the code would do next without a timer. */
const settled = async () => { for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve)); };

let passed = false;
try {
  // bv2u. Regression caught: a user's chat message the router cannot place is parked in Unspecified (and goes unanswered) instead of opening a new thread; other events still park.
  {
    const dir = await mkdtemp(join(tmp, "chat-unparked-"));
    const seenU: Event[] = [];
    const o = new Orchestrator({ router: new ScriptedRouter(() => "Unspecified"), interfaces: () => [], threadHandler: { name: "threads", receive(e) { seenU.push(e); } }, unspecifiedFile: join(dir, "u.jsonl"), dataDir: dir, log: (m) => logs.push(m) });
    o.start();
    o.submit("TelegramDM", { type: "telegram.message", payload: { text: "그거 어떻게 됐어" } });
    o.submit("check", { type: "mystery", payload: "x" });
    await o.idle();
    assert.deepEqual(seenU.map((e) => e.type), ["telegram.message"]);
    assert.ok(seenU[0]?.threadId !== undefined && o.threads.has(seenU[0].threadId));
    assert.deepEqual(o.inbox().map((p) => p.event.type), ["mystery"]);
    await o.stop();
  }

  // bv2v. Regression caught: a one-shot question (/rqq) the main session answered alone ran no worker turn, so nothing called exit and the thread stayed open forever.
  {
    const dir = await mkdtemp(join(tmp, "oneshot-front-"));
    const seenV: Event[] = [];
    const o = new Orchestrator({ router: new ScriptedRouter(({ state }) => (state.type === "discord.message" ? "새 스레드" : "Null")), interfaces: () => [], threadHandler: { name: "threads", receive(e) { seenV.push(e); } }, front: async () => ({ reply: "응", react: "", forward: false, stop: false }), unspecifiedFile: join(dir, "u.jsonl"), dataDir: dir, log: (m) => logs.push(m) });
    o.start();
    o.submit("DiscordDM", { type: "discord.message", payload: { text: "테스트 질문", oneShot: true } });
    o.submit("DiscordDM", { type: "discord.message", payload: { text: "그냥 대화" } });
    await o.idle();
    assert.equal(seenV.length, 0);
    const open = o.threads.list();
    assert.equal(open.length, 1, "only the ordinary conversation stays open");
    await o.stop();
  }

  // bv2v2. Regression caught: after a restart cut a worker's turn, the main session answered the redelivered message again,
  // and could settle it there, so the cut work was dropped.
  {
    const dir = await mkdtemp(join(tmp, "front-redelivery-"));
    const attempts: number[] = [];
    let fronts = 0;
    const mkF = () => new Orchestrator({
      router: new ScriptedRouter(({ state }) => (state.type === "telegram.message" ? "새 스레드" : "Null")),
      interfaces: () => [],
      threadHandler: { name: "threads", async receive(_e, ctx) { attempts.push(ctx.attempt); if (ctx.attempt === 1) await new Promise(() => {}); } },
      front: async () => ({ reply: "", react: "", forward: ++fronts === 1, stop: false }),
      unspecifiedFile: join(dir, "u.jsonl"),
      dataDir: dir,
      log: (m) => logs.push(m),
    });
    const cutOff = mkF();
    cutOff.start();
    cutOff.submit("TelegramDM", { type: "telegram.message", payload: { text: "일 해 줘" } });
    await until(() => attempts.length > 0, "the worker's turn");
    const again = mkF();
    again.start();
    await again.idle();
    assert.deepEqual([attempts, fronts], [[1, 2], 1], "the redelivered message goes straight to the worker");
    await again.stop();
  }

  // bv2w. Regression caught: a side question (btw) the main session could not answer alone was steered into the running
  // turn, interrupting the work; it must be answered beside the turn, and still reach the turn when no aside answers it.
  for (const answered of [true, false]) {
    const dir = await mkdtemp(join(tmp, "btw-aside-"));
    const seenW: string[] = [];
    const asked: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const o = new Orchestrator({
      router: new ScriptedRouter(({ state, criteria }) => (state.type === "telegram.message" ? (Object.keys(criteria).find((l) => l.startsWith("thread:")) ?? "새 스레드") : "Null")),
      interfaces: () => [],
      threadHandler: {
        name: "threads",
        async receive(e) {
          seenW.push(String((e.payload as { text?: unknown }).text));
          if (seenW.length === 1) await held;
        },
        async aside(_threadId, question) {
          asked.push(question);
          return answered ? "PR 123이야." : undefined;
        },
      },
      front: async ({ message }) => (message === "그 PR 몇 번이야?" ? { reply: "", react: "👀", forward: true, stop: false, btw: true } : { reply: "", react: "", forward: true, stop: false }),
      unspecifiedFile: join(dir, "u.jsonl"),
      dataDir: dir,
      log: (m) => logs.push(m),
    });
    o.start();
    const first = o.submit("TelegramDM", { type: "telegram.message", payload: { text: "일 해 줘" } });
    await until(() => seenW.length > 0, "the turn");
    o.submit("TelegramDM", { type: "telegram.message", payload: { text: "그 PR 몇 번이야?" } });
    await until(() => asked.length > 0, "the aside");
    await settled();
    release();
    await o.idle();
    assert.equal(asked.length, 1, `btw asks the aside while the turn runs (first ${first.id})`);
    assert.deepEqual(seenW, answered ? ["일 해 줘"] : ["일 해 줘", "그 PR 몇 번이야?"], answered ? "an answered btw never reaches the turn" : "an unanswered btw still reaches the turn");
    await o.stop();
  }

  // bv2x. Regression caught: the main session was given no clock and undated lines, so it told the user to go to a meeting
  // that was already over.
  {
    const dir = await mkdtemp(join(tmp, "front-clock-"));
    const given: { status: string; recent: string }[] = [];
    const o = new Orchestrator({
      router: new ScriptedRouter(({ state }) => (state.type === "telegram.message" ? "새 스레드" : "Null")),
      interfaces: () => [],
      threadHandler: { name: "threads", receive() {} },
      transcript: { record() {}, search: () => [{ at: "2026-01-02T07:46:00.000Z", direction: "in", type: "telegram.message", text: "이따 미팅" }] },
      front: async ({ status, recent }) => { given.push({ status, recent }); return { reply: "", react: "", forward: true, stop: false }; },
      unspecifiedFile: join(dir, "u.jsonl"),
      dataDir: dir,
      log: (m) => logs.push(m),
    });
    o.start();
    o.submit("TelegramDM", { type: "telegram.message", payload: { text: "배달 막혔어" } });
    await o.idle();
    assert.match(given[0]?.status ?? "", /^현재 시각: \d{4}-\d\d-\d\d \d\d:\d\d KST\n/);
    assert.match(given[0]?.recent ?? "", /2026-01-02 16:46 KST \[telegram\.message\] 이따 미팅/);
    await o.stop();
  }

  // bv2y. Regression caught: the main session's reaction to a web chat message (which has no messageId) was dropped, yet the
  // worker was told it had been made, so the user saw nothing until the worker's first answer.
  for (const [iface, shown] of [["WebChat", true], ["Console", false]] as const) {
    const dir = await mkdtemp(join(tmp, "front-react-"));
    const seenY: Event[] = [];
    const o = new Orchestrator({ router: new ScriptedRouter(() => "Null"), interfaces: () => [createWebChat().iface], threadHandler: { name: "threads", receive(e) { seenY.push(e); } }, front: async () => ({ reply: "", react: "👌", forward: true, stop: false }), unspecifiedFile: join(dir, "u.jsonl"), dataDir: dir, log: (m) => logs.push(m) });
    o.start();
    const { id } = await o.openThread({ interface: iface }, undefined);
    const said = o.submit("WebChat", { type: "webchat.message", threadId: id, payload: { text: "이거 고쳐 줘" } });
    await o.idle();
    const reactions = o.threadLog(id)!.log.filter((l) => l.event.type === "reaction").map((l) => (l.event.payload as { messageId?: unknown }).messageId);
    assert.deepEqual(reactions, shown ? [said.id] : [], `${iface}: the reaction names the message's event`);
    assert.deepEqual((seenY.at(-1)?.payload as { front?: unknown }).front, shown ? { react: "👌" } : undefined, `${iface}: the worker hears only of a reaction that was shown`);
    await o.stop();
  }

  // bv3. An event submitted while the orchestrator drains is journaled, not dispatched, and a new process replays it.
  {
    const dir = await mkdtemp(join(tmp, "drain-replay-"));
    const mkD = () => new Orchestrator({ router: new ScriptedRouter(() => "Unspecified"), interfaces: () => [], threadHandler: { name: "threads", receive() {} }, unspecifiedFile: join(dir, "u.jsonl"), dataDir: dir, log: (m) => logs.push(m) });
    const old = mkD();
    old.start();
    await old.drain();
    const during = old.submit("check", { type: "mystery", payload: "late" });
    await settled();
    assert.equal(old.inbox().length, 0); // the draining process did not handle it
    const next = mkD();
    next.start();
    await next.idle();
    assert.deepEqual(next.inbox().map((p) => p.event.id), [during.id]);
  }
passed = true;
} finally {
  await finish(passed);
}
