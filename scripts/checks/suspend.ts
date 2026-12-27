// Checks: a restart in the middle of a turn. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { AgentCatalog, PromptStore } from "../../src/agents/agents.ts";
import { keepIn } from "../../src/durable/kept.ts";
import { untilCalm } from "../../src/orchestrator/calm.ts";
import { Orchestrator } from "../../src/orchestrator/orchestrator.ts";
import { ScriptedRouter } from "../../src/router/scripted.ts";
import { BACKEND, createAgentThread, REDELIVERY_NOTE, RESUME_PROMPT, type TaskControl } from "../../src/threads/agent-thread.ts";
import { finish, logs, tmp } from "../check-light.ts";

let passed = false;
try {
  // s4. Regression caught: a new session is recorded only when its first turn returns, so a restart during that turn starts
  // over from the handoff document and what the turn had found is lost.
  {
    type Session = NonNullable<ReturnType<Parameters<ReturnType<typeof createAgentThread>["receive"]>[1]["thread"]["session"]>>;
    let stored: Session | undefined = { backend: BACKEND, handoff: "DOC" };
    const resumedWith: (string | undefined)[] = [];
    let cut = true;
    const restarting = createAgentThread({
      async run({ sessionId, onResumable }) {
        resumedWith.push(sessionId);
        if (cut) { onResumable?.("s11"); throw new Error("process died"); }
        return { sessionId: "s11", text: "ok", usage: {} };
      },
      async finishedTurn() { return false; },
    });
    const deliver = (attempt: number) => restarting.receive(
      { id: "ev-5", type: "thread-follow", source: "check", payload: "x", threadId: "t2", createdAt: "" },
      { attempt, emit() {}, composing() {}, endThread() {}, thread: { origin: { interface: "Orchestrator" }, session: () => stored, recordSession(s) { stored = s; }, recordUi() {} } },
    );
    await assert.rejects(async () => deliver(1), /process died/);
    cut = false;
    await deliver(2);
    assert.deepEqual(resumedWith, [undefined, "s11"]);
  }

  // s5. Regression caught: a restart cuts a running turn (or waits out the drain cap) instead of suspending it between tool
  // calls; the suspended event is marked done and lost, or starts over in the next process; an event waiting behind it starts
  // a turn while draining; a send during the drain hangs; a handoff the suspended turn already made is dropped.
  for (const handsOff of [false, true]) {
    const dir = await mkdtemp(join(tmp, "suspend-turn-"));
    const prompts: { prompt: string; sessionId: string | undefined }[] = [];
    let control: TaskControl | undefined;
    let running!: () => void;
    const started = new Promise<void>((resolve) => { running = resolve; });
    const process = (first: boolean) => new Orchestrator({
      router: new ScriptedRouter(({ state }) => (state.type === "message" ? "Null" : "새 스레드")),
      interfaces: () => [],
      threadHandler: createAgentThread({
        async run({ prompt, sessionId, tools, onResumable, suspendable }) {
          prompts.push({ prompt, sessionId });
          if (!first) return { sessionId: sessionId ?? "s13", text: "ok", usage: {} };
          onResumable?.("s12");
          const asked = new Promise<void>((resolve) => suspendable?.(resolve));
          running();
          await asked;
          if (handsOff) tools.handoff("DOC");
          else await tools.sendMessage("so far");
          suspendable?.(undefined);
          return { sessionId: "s12", text: "", usage: undefined, suspended: "clean" };
        },
        async finishedTurn() { return true; }, // the cut text may read as an ending
      }, { keep: keepIn(dir), tasks: { max: 1, done() {}, control: (c) => { control = c; } } }),
      unspecifiedFile: join(dir, "u.jsonl"), dataDir: dir, log: (m) => logs.push(m),
    });
    const old = process(true);
    old.start();
    const event = old.submit("check", { type: "x", payload: "work" });
    await started;
    const threadId = old.threads.list()[0]!.id;
    const waiting = old.submit("check", { type: "x", threadId, payload: "next" });
    for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve)); // it is in line behind the running turn
    const drained = old.drain().then(() => true);
    void control?.suspendAll();
    assert.ok(await Promise.race([drained, new Promise<false>((resolve) => setTimeout(() => resolve(false), 5_000).unref())]), "a suspended turn does not hold the drain");
    assert.equal(prompts.length, 1, "nothing starts while draining");
    const next = process(false);
    next.start();
    await next.idle();
    const after = prompts.slice(1);
    if (handsOff) {
      assert.equal(after.length, 1, "a turn that handed off is over");
      assert.ok(after[0]!.sessionId === undefined && after[0]!.prompt.includes("DOC") && after[0]!.prompt.includes(`[event ${waiting.id}]`));
    } else {
      assert.deepEqual(after[0], { prompt: `[event ${event.id}] ${RESUME_PROMPT}`, sessionId: "s12" });
      assert.equal(after.length, 2);
      assert.ok(after[1]!.prompt.startsWith(`[event ${waiting.id}] x`) && !after[1]!.prompt.includes(REDELIVERY_NOTE));
    }
    await next.stop();
  }

  // s5b. Regression caught: a deploy that edits the prompt makes the turn it suspended start over in a new session.
  {
    const dir = await mkdtemp(join(tmp, "suspend-prompt-"));
    const base = join(dir, "base.md");
    writeFileSync(base, "BASE");
    const catalog = new AgentCatalog({ dir: join(dir, "agents") });
    const runs: { prompt: string; sessionId: string | undefined; system: string | undefined }[] = [];
    let control: TaskControl | undefined;
    let running!: () => void;
    const started = new Promise<void>((resolve) => { running = resolve; });
    const process = (first: boolean) => new Orchestrator({
      router: new ScriptedRouter(() => "Null"),
      interfaces: () => [],
      threadHandler: createAgentThread({
        async run({ prompt, sessionId, tools, agent, onResumable, suspendable }) {
          runs.push({ prompt, sessionId, system: agent?.systemPrompt });
          if (prompt.startsWith("[agent change]")) tools.handoff("DOC");
          if (!first) return { sessionId: sessionId ?? "p2", text: "ok", usage: {} };
          onResumable?.("p1");
          const asked = new Promise<void>((resolve) => suspendable?.(resolve));
          running();
          await asked;
          suspendable?.(undefined);
          return { sessionId: "p1", text: "", usage: undefined, suspended: "clean" };
        },
      }, { keep: keepIn(dir), agents: { resolve: (id) => catalog.resolve(id, base), prompts: new PromptStore(join(dir, "prompts")) }, tasks: { max: 1, done() {}, control: (c) => { control = c; } } }),
      unspecifiedFile: join(dir, "u.jsonl"), dataDir: dir, agents: catalog, log: (m) => logs.push(m),
    });
    const old = process(true);
    old.start();
    const t = old.threads.open({ interface: "Console" }, { agent: "opus" });
    const event = old.submit("check", { type: "x", threadId: t.id, payload: "work" });
    await started;
    const drained = old.drain();
    void control?.suspendAll();
    await drained;
    writeFileSync(base, "BASE v2");
    const next = process(false);
    next.start();
    await next.idle();
    assert.deepEqual(runs.slice(1), [{ prompt: `[event ${event.id}] ${RESUME_PROMPT}`, sessionId: "p1", system: "BASE" }], "the suspended turn goes on under its own prompt");
    next.submit("check", { type: "x", threadId: t.id, payload: "after" });
    await next.idle();
    assert.deepEqual(runs.slice(2).map((r) => [r.prompt.startsWith("[agent change]"), r.sessionId, r.system]), [[true, "p1", "BASE"], [false, undefined, "BASE v2"]]);
    await next.stop();
  }

  // s6. Regression caught: a drain begins inside a long tool call (the call is cut, or everyone waits for it), or a deploy
  // never comes while other threads keep starting calls, or it waits past the time the supervisor gives.
  {
    const wait = async (callSince: (t: number) => number | undefined, withinMs: number) => {
      let t = 1_000_000;
      const from = t;
      await untilCalm(() => { const s = callSince(t - from); return s === undefined ? undefined : from + s; }, withinMs, { now: () => t, sleep: async (ms) => { t += ms; } });
      return t - from;
    };
    assert.equal(await wait(() => undefined, 600_000), 0);
    assert.equal(await wait((t) => t, 600_000), 0, "a call that just began ends within the drain");
    const long = await wait((t) => (t < 90_000 ? -60_000 : undefined), 600_000);
    assert.ok(long >= 90_000 && long < 91_000, "a call already running is waited for");
    const busy = await wait((t) => (t < 60_000 ? -5_000 : t - 10_000), 600_000);
    assert.ok(busy >= 60_000 && busy < 95_000, "calls begun since do not put the drain off for good");
    assert.equal(await wait(() => -5_000, 60_000), 60_000);
    assert.equal(await wait(() => -5_000, 0), 0);
  }
  passed = true;
} finally {
  await finish(passed);
}
