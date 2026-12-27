// Checks: agents. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { Orchestrator } from "../../src/orchestrator/orchestrator.ts";
import { ResourceBroker } from "../../src/orchestrator/resources.ts";
import type { Event } from "../../src/orchestrator/event.ts";
import type { Interface } from "../../src/interfaces/interface.ts";
import { createWebChat } from "../../src/interfaces/web-chat.ts";
import { ScriptedRouter } from "../../src/router/scripted.ts";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { keepIn } from "../../src/durable/kept.ts";
import { BACKEND, createAgentThread, REDELIVERY_NOTE, RESUME_PROMPT, type AgentBackend, type AgentTools, type TaskControl } from "../../src/threads/agent-thread.ts";
import { transcriptStamp } from "../../src/threads/sdk-env.ts";
import { toolUseIds, turnFinished } from "../../src/threads/tool-calls.ts";
import type { ThreadEvent } from "@openai/codex-sdk";
import { fileURLToPath } from "node:url";
import { AgentCatalog, PromptStore } from "../../src/agents/agents.ts";
import { untilCalm } from "../../src/orchestrator/calm.ts";
import { followCodexTurn } from "../../src/threads/codex-backend.ts";
import { geminiAppBackend } from "../../src/threads/gemini-app-backend.ts";
import type { ToolDeps } from "../../src/threads/tools.ts";
import { eventGuides } from "../../src/threads/event-guides.ts";
import { Transcript } from "../../src/memory/transcript.ts";
import { tmp, unspecifiedFile, logs, until, readAll, routed, router, orchestrator, finish } from "./fixture.ts";

let passed = false;
try {

  // The panel's tool-call cache stamps a transcript by a stat at Claude Code's path, not by reading it.
  {
    const config = join(tmp, "claude-config");
    const cwd = "/Users/x/Library/Application Support/rhobot/agent-cwd";
    const dir = join(config, "projects", "-Users-x-Library-Application-Support-rhobot-agent-cwd");
    mkdirSync(dir, { recursive: true });
    assert.equal(transcriptStamp("abc-1", cwd, config), undefined);
    writeFileSync(join(dir, "abc-1.jsonl"), "{}\n");
    const first = transcriptStamp("abc-1", cwd, config);
    assert.match(first ?? "", /^stat:[\d.]+:3$/);
    appendFileSync(join(dir, "abc-1.jsonl"), "{}\n");
    assert.notEqual(transcriptStamp("abc-1", cwd, config), first);
    assert.equal(transcriptStamp("../abc-1", cwd, config), undefined);
  }

  // Agents over a fake backend (our own seam, not a mock of the SDK).
  const FINAL = "FINAL-TEXT-NOT-FOR-THE-USER";
  const calls: { threadId: string; prompt: string; sessionId: string | undefined }[] = [];
  let sessionCounter = 0;
  const fakeBackend: AgentBackend = {
    async run({ threadId, prompt, sessionId, tools }) {
      calls.push({ threadId, prompt, sessionId });
      if (prompt.includes("handoff-please")) tools.handoff("DOC: where we are");
      if (prompt.includes("exit-please")) tools.exit();
      tools.startMessage();
      tools.sendMessage(`reply to ${calls.length}`);
      return { sessionId: sessionId ?? `s${++sessionCounter}`, text: FINAL, usage: { output_tokens: 7 } };
    },
  };
  const agentRouter = new ScriptedRouter(({ state, criteria }) => {
    if (state.type === "thread-start") return "새 스레드";
    if (state.type === "thread-follow") return Object.keys(criteria).find((label) => label.startsWith("thread:")) ?? "Unspecified";
    return state.type === "message" ? "Spy" : "Null";
  });
  const spied: Event[] = [];
  const spy: Interface = { name: "Spy", describe: "records messages", deliver(event) { spied.push(event); } };
  const dirH = join(tmp, "durable-h");
  const agent = new Orchestrator({ router: agentRouter, interfaces: () => [], builtinInterfaces: [spy], threadHandler: createAgentThread(fakeBackend, { skillsRead: () => ["shopping"] }), unspecifiedFile: join(dirH, "u.jsonl"), dataDir: dirH, log: (m) => logs.push(m) });
  agent.start();

  // o. Regression caught: an event routed to a thread never reaches the backend, or send_message does not come back as a message event from that thread to the interface the router picks for the Orchestrator origin.
  agent.submit("check", { type: "thread-start", payload: "hello" });
  await agent.idle();
  const [agentThreadInfo] = agent.threads.list();
  assert.ok(agentThreadInfo);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.threadId, agentThreadInfo.id);
  assert.match(calls[0]?.prompt ?? "", /^\[event [^\]]+\] thread-start\nhello$/);
  assert.equal(calls[0]?.sessionId, undefined);
  assert.equal(spied.length, 1);
  assert.equal(spied[0]?.type, "message");
  assert.equal(spied[0]?.source, "AgentThread");
  assert.equal(spied[0]?.threadId, agentThreadInfo.id);
  assert.deepEqual(spied[0]?.payload, { text: "reply to 1" });
  assert.deepEqual(spied[0]?.target, { interface: "Spy" });
  assert.deepEqual(agentRouter.requests.map((r) => r.state.type), ["thread-start", "message"]);
  assert.equal(agent.threads.session(agentThreadInfo.id)?.sessionId, "s1");

  // p. Regression caught: the next event to a thread starts a fresh backend session instead of resuming the recorded one.
  agent.submit("check", { type: "thread-follow", payload: "again" });
  await agent.idle();
  assert.equal(calls[1]?.sessionId, "s1");

  // q. Regression caught: handoff drops the document, keeps the old session, or opens a new rhobot thread.
  agent.submit("check", { type: "thread-follow", payload: "handoff-please" });
  await agent.idle();
  const { at: handoffAt, ...handoffSession } = agent.threads.session(agentThreadInfo.id) ?? { backend: "" };
  assert.deepEqual(handoffSession, { backend: BACKEND, handoff: "DOC: where we are", reason: "agent", from: "s1" });
  assert.match(handoffAt ?? "", /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual(agent.threads.rollovers(agentThreadInfo.id)?.count, 1);
  agent.submit("check", { type: "thread-follow", payload: "next" });
  await agent.idle();
  assert.equal(calls[3]?.sessionId, undefined);
  assert.ok(calls[3]?.prompt.includes("DOC: where we are"));
  // Regression caught: the session after a handoff answered a follow-up without the skill its predecessor followed, and repeated a direction the user had rejected there.
  assert.ok(calls[3]?.prompt.includes("읽은 스킬: shopping"), "a session opened from a handoff is told which skills the thread read");
  assert.ok(!calls[4]?.prompt.includes("읽은 스킬"), "the skill reminder rides only on the new session's first prompt");
  assert.equal(agent.threads.session(agentThreadInfo.id)?.sessionId, "s2");
  assert.equal(agent.threads.list().length, 1);
  agent.submit("check", { type: "thread-follow", payload: "after" });
  await agent.idle();
  assert.equal(calls[4]?.sessionId, "s2");
  assert.ok(!calls[4]?.prompt.startsWith("DOC"), "handoff document is sent once, to the new session only");

  // r. Regression caught: exit leaves the thread open, or archives before the event is done and throws.
  agent.submit("check", { type: "thread-follow", payload: "exit-please" });
  await agent.idle();
  assert.equal(agent.threads.has(agentThreadInfo.id), false);
  assert.ok(existsSync(join(dirH, "archive", "threads", `${agentThreadInfo.id}.jsonl`)));
  assert.equal(existsSync(join(dirH, "threads", `${agentThreadInfo.id}.jsonl`)), false);
  await agent.stop();

  // Regression caught: an event whose instructions left the system prompt reaches the model without them, or drags them along every time.
  {
    const guideCalls: string[] = [];
    const guideBackend: AgentBackend = { async run({ prompt, sessionId }) { guideCalls.push(prompt); return { sessionId: sessionId ?? "g1", text: "", usage: {}, ...(prompt.includes("compacts-midway") ? { compacted: true as const } : {}) }; } };
    const guideDir = join(tmp, "durable-guides");
    const guideRouter = new ScriptedRouter(({ criteria }) => Object.keys(criteria).find((label) => label.startsWith("thread:")) ?? "새 스레드");
    const guideAgent = new Orchestrator({ router: guideRouter, interfaces: () => [], builtinInterfaces: [spy], threadHandler: createAgentThread(guideBackend), unspecifiedFile: join(guideDir, "u.jsonl"), dataDir: guideDir, log: (m) => logs.push(m) });
    guideAgent.start();
    // The fourth run compacts its session midway, so the fifth event gets its guide again.
    for (const [type, url] of [["watch.failed", "u"], ["watch.failed", "u"], ["backup.failed", "u"], ["watch.failed", "compacts-midway"], ["watch.failed", "u"]] as const) {
      guideAgent.submit("check", { type, payload: { url } });
      await guideAgent.idle();
    }
    await guideAgent.stop();
    assert.match(guideCalls[0] ?? "", /^\[event [^\]]+\] watch\.failed\n[\s\S]*\[이벤트 지침\]\nwatch\.failed/);
    assert.doesNotMatch(guideCalls[1] ?? "", /이벤트 지침/);
    assert.match(guideCalls[2] ?? "", /\[이벤트 지침\]\nbackup\.failed/);
    assert.doesNotMatch(guideCalls[3] ?? "", /이벤트 지침/);
    assert.match(guideCalls[4] ?? "", /\[이벤트 지침\]\nwatch\.failed/);

    const has = (event: { type: string; payload?: unknown }, head: string) => eventGuides(event, new Set()).includes(`\n${head}`);
    assert.ok(has({ type: "batch", payload: { events: [{ type: "mail.received", payload: {} }, { type: "rss.item", payload: {} }] } }, "mail.received(payload"));
    assert.ok(has({ type: "telegram.message", payload: { text: "", file: {} } }, "telegram.message에 payload.file"));
    assert.equal(eventGuides({ type: "telegram.message", payload: { text: "hi" } }, new Set()), "");
    assert.ok(has({ type: "discord.message", payload: { public: true } }, "discord.message(payload"));
    for (const type of ["jira.issue.updated", "github.notification", "file.changed", "watch.changed", "rss.item", "backup.recovered", "watch.recovered"]) assert.notEqual(eventGuides({ type }, new Set()), "", type);
  }

  // d(final text). Regression caught: the agent's final response text leaks to an interface, the journal or Unspecified (only send_message may show the user anything).
  assert.equal(spied.length, 6);
  assert.ok(spied.every((e) => !JSON.stringify(e).includes(FINAL)));
  assert.ok(!(await readAll(join(dirH, "events"))).includes(FINAL));
  assert.equal(existsSync(join(dirH, "u.jsonl")), false);

  // s. Regression caught: crash after the turn finished but before the session was recorded makes the agent answer (and send) twice.
  let runsForS = 0;
  const recovering = createAgentThread({
    async run() { runsForS++; return { sessionId: "s9", text: "fresh", usage: {} }; },
    async finishedTurn(sessionId, marker) { return sessionId === "s9" && marker === "[event ev-1]"; },
  });
  const emittedForS: unknown[] = [];
  await recovering.receive(
    { id: "ev-1", type: "thread-follow", source: "check", payload: "x", threadId: "t1", createdAt: "" },
    { attempt: 2, emit: (input) => emittedForS.push(input), composing() {}, endThread() {}, thread: { origin: { interface: "Orchestrator" }, session: () => ({ backend: BACKEND, sessionId: "s9" }), recordSession() {}, recordUi() {} } },
  );
  assert.equal(runsForS, 0);
  assert.deepEqual(emittedForS, []);

  // s2. Regression caught: a redelivered event cut mid-turn runs again with no word that its earlier attempt may have acted,
  // so the agent repeats side effects (a second message, a duplicate comment); a first delivery must not carry the note.
  const redeliveryPrompts: string[] = [];
  const redelivering = createAgentThread({
    async run({ prompt }) { redeliveryPrompts.push(prompt); return { sessionId: "s10", text: "ok", usage: {} }; },
    async finishedTurn() { return false; },
  });
  for (const attempt of [2, 1]) {
    await redelivering.receive(
      { id: `ev-r${attempt}`, type: "thread-follow", source: "check", payload: "x", threadId: "t1", createdAt: "" },
      { attempt, emit() {}, composing() {}, endThread() {}, thread: { origin: { interface: "Orchestrator" }, session: () => ({ backend: BACKEND, sessionId: "s10" }), recordSession() {}, recordUi() {} } },
    );
  }
  assert.equal(redeliveryPrompts.length, 2);
  assert.ok(redeliveryPrompts[0]!.includes(REDELIVERY_NOTE));
  assert.ok(!redeliveryPrompts[1]!.includes(REDELIVERY_NOTE));

  // s2b. Regression caught: threads the user did not wake pile messages into their chat without seeing each other's; or the
  // pile holds back an answer to the user, holds a message twice in one turn, or outlives the user's next word; or an
  // answer given in the panel hides the pile, or a question already in the chat is missing from it and gets asked again.
  {
    const transcript = new Transcript(join(tmp, "pile"));
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
    const event = (id: string, type: string, minutesAgo: number, payload: unknown): Event => ({ id, type, source: "check", payload, createdAt: at(minutesAgo) });
    transcript.record("other", "in", event("u1", "telegram.message", 30, { text: "hi" }));
    transcript.record("other", "out", event("o1", "message", 20, { text: "deployed" }));
    transcript.receipt("other", "o1", [7]);
    transcript.record("panel", "out", event("o2", "message", 19, { text: "panel only" }));
    transcript.record("other", "out", event("o3", "message", 18, { text: "approve it?", request: { id: "q1", kind: "decision", options: ["deploy"] } }));
    transcript.receipt("other", "o3", [8]);
    transcript.record("panel", "in", event("u0", "user.decision", 17, { requestId: "p1", choice: "ok" }));
    assert.deepEqual(transcript.sentSinceUser().map((e) => [e.text, e.requestId]), [["deployed", undefined], ["approve it? [선택지: deploy]", "q1"]]);
    const sent: unknown[] = [];
    const refusals: string[] = [];
    const sender = createAgentThread({
      async run({ tools }) {
        for (let i = 0; i < 2; i++) {
          try { await tools.sendMessage("more"); } catch (error) { refusals.push((error as Error).message); }
        }
        return { sessionId: "s14", text: "ok", usage: {} };
      },
      async finishedTurn() { return false; },
    }, { transcript });
    const turn = (type: string, payload: unknown = "x", thread = sender) => thread.receive(
      { id: `ev-${type}`, type, source: "check", payload, threadId: "t3", createdAt: "" },
      { attempt: 1, emit: (input) => sent.push(input), composing() {}, endThread() {}, thread: { origin: { interface: "TelegramDM", address: 1 }, session: () => undefined, recordSession() {}, recordUi() {} } },
    );
    await turn("deploy.succeeded");
    assert.equal(refusals.length, 1);
    assert.ok(refusals[0]!.includes("deployed") && !refusals[0]!.includes("panel only"));
    assert.equal(sent.length, 1);
    await turn("telegram.message");
    assert.equal(refusals.length, 1);
    await turn("batch", { events: [{ type: "telegram.message", payload: {} }, { type: "telegram.message", payload: {} }] });
    assert.equal(refusals.length, 1, "messages sent in a row are the user speaking");
    // The Gemini backend sends its final text itself: the refusal goes back to the model instead of failing the turn.
    for (const again of [true, false]) {
      const before: number = sent.length;
      const asked: { role: string; content: string | null }[][] = [];
      const gemini = createAgentThread(geminiAppBackend({
        sessionsDir: join(tmp, `gemini-pile-${again}`), systemPromptFile: fileURLToPath(new URL("../../config/agent-thread.md", import.meta.url)), deps: {} as ToolDeps,
        fetch: async () => (async (_url: unknown, init?: RequestInit) => {
          asked.push((JSON.parse(String(init?.body)) as { messages: { role: string; content: string | null }[] }).messages);
          const call = again && asked.length === 2;
          return new Response(JSON.stringify({ choices: [{ message: call ? { content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "send_message", arguments: JSON.stringify({ text: "needed" }) } }] } : { content: "a line" } }] }));
        }) as typeof fetch,
      }), { transcript });
      await turn("deploy.succeeded", "x", gemini);
      assert.ok(asked[1]?.at(-1)?.content?.includes("deployed"));
      assert.equal(sent.length - before, again ? 1 : 0);
    }
    transcript.record("other", "in", event("u2", "user.decision", 1, { requestId: "r", choice: "deploy" }));
    await turn("deploy.succeeded");
    assert.deepEqual([refusals.length, sent.length], [1, 8]);
  }

  // s3. Regression caught: text written between tool calls counts as the turn's end, so a turn cut mid-work by a restart is
  // taken for answered and never resumed; or an earlier cut attempt hides that the redelivered one finished.
  {
    const user = (...content: unknown[]) => ({ type: "user", message: { role: "user", content } });
    const reply = (stop_reason: string | null, ...content: unknown[]) => ({ type: "assistant", message: { role: "assistant", stop_reason, content } });
    const ask = user({ type: "text", text: "[event ev-3] webchat.message\nmeasure it" });
    const said = { type: "text", text: "measuring now" };
    const call = { type: "tool_use", id: "c1", name: "x", input: {} };
    const result = user({ type: "tool_result", tool_use_id: "c1", content: "[event ev-3]" });
    const done = reply("end_turn", { type: "text", text: "done" });
    const cases: [string, { type: string; message: unknown }[], boolean][] = [
      ["cut while a call runs", [ask, reply(null, said), reply("tool_use", call)], false],
      ["cut after a result", [ask, reply("tool_use", said, call), result], false],
      ["cut between a text and its call", [ask, reply("tool_use", said)], false],
      ["finished", [ask, reply("tool_use", said, call), result, done], true],
      ["finished, then another prompt was cut", [ask, done, user({ type: "text", text: "[event ev-4] x" }), reply("tool_use", call)], true],
      ["cut once, finished when redelivered", [ask, reply("tool_use", call), ask, done], true],
      ["finished prompt absent", [done], false],
    ];
    for (const [name, messages, want] of cases) assert.equal(turnFinished(messages, "[event ev-3]"), want, name);
  }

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
    await new Promise((resolve) => setTimeout(resolve, 50));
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

  // s7. Regression caught: a Gemini turn runs on through a drain, stops with a call that has no result (the app rejects the
  // transcript for good), runs a finished call again, loses the event, or sends its closing note as a second answer.
  for (const during of ["tool", "model"] as const) {
    const sent: string[] = [];
    const bodies: { role: string; content: string | null }[][] = [];
    let suspend: (() => void) | undefined;
    let since: (() => number | undefined) | undefined;
    const backend = geminiAppBackend({
      sessionsDir: join(tmp, `gemini-suspend-${during}`), systemPromptFile: fileURLToPath(new URL("../../config/agent-thread.md", import.meta.url)), deps: {} as ToolDeps,
      fetch: async () => (async (_url: unknown, init?: RequestInit) => {
        bodies.push((JSON.parse(String(init?.body)) as { messages: { role: string; content: string | null }[] }).messages);
        const reply = (message: unknown) => new Response(JSON.stringify({ choices: [{ message }] }));
        if (bodies.length === 1) return reply({ content: null, tool_calls: ["c1", "c2"].map((id) => ({ id, type: "function", function: { name: "send_message", arguments: JSON.stringify({ text: `hi ${id}` }) } })) });
        if (during === "model" && bodies.length === 2) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
            assert.equal(since?.(), undefined);
            suspend?.();
          });
        }
        return reply({ content: "closing note" });
      }) as typeof fetch,
    });
    const tools = {
      startMessage() {},
      sendMessage(text: string) {
        sent.push(text);
        if (during === "tool" && sent.length === 1) { assert.ok(since?.() !== undefined); suspend?.(); }
      },
    } as unknown as AgentTools;
    const suspendable = (s: (() => void) | undefined, c?: () => number | undefined) => { suspend = s; since = c; };
    const first = await backend.run({ threadId: "t", prompt: "[event e1] work", tools, suspendable });
    assert.deepEqual([first.suspended, first.text, sent], ["clean", "", ["hi c1", "hi c2"]], during);
    const next = await backend.run({ threadId: "t", prompt: `[event e1] ${RESUME_PROMPT}`, sessionId: first.sessionId, tools, suspendable });
    assert.deepEqual([next.sessionId, next.suspended, next.text, sent.length], [first.sessionId, undefined, "closing note", 2], during);
    assert.deepEqual(bodies.at(-1)?.map((m) => m.role), ["system", "user", "assistant", "tool", "tool", "user"], during);
    assert.equal((await backend.toolCalls?.(first.sessionId))?.get("e1")?.length, 2, "the resumed event keeps its calls on the panel");
  }

  // s8. Regression caught: a Codex turn is stopped while a call runs, or right at its end, before the model has read the
  // result (the session may lack it, so the resumed turn runs the call again); an answer that is done is thrown away.
  {
    const follow = async (steps: (ThreadEvent | "suspend")[]) => {
      let stopped = false;
      let seen = 0;
      let suspend: (() => void) | undefined;
      const turn = await followCodexTurn((async function* () {
        for (const step of steps) {
          if (stopped) throw new Error("aborted");
          if (step === "suspend") suspend?.();
          else { seen++; yield step; }
        }
        if (stopped) throw new Error("aborted");
      })(), () => { stopped = true; }, (s) => { suspend = s; });
      return [turn.suspended, turn.text, seen];
    };
    const item = (type: "item.started" | "item.completed", id: string, kind: string, text = "") => ({ type, item: { id, type: kind, text } }) as unknown as ThreadEvent;
    const done = { type: "turn.completed", usage: {} } as unknown as ThreadEvent;
    const a = [item("item.started", "1", "mcp_tool_call"), item("item.started", "2", "command_execution")];
    const b = [item("item.completed", "1", "mcp_tool_call"), item("item.completed", "2", "command_execution")];
    const think = item("item.completed", "3", "reasoning");
    const say = item("item.completed", "4", "agent_message", "answer");
    assert.deepEqual(await follow([...a, "suspend", ...b, think, say, done]), ["clean", "", 5]);
    assert.deepEqual(await follow([...a, ...b, "suspend", say, done]), [undefined, "answer", 6]);
    assert.deepEqual(await follow([think, "suspend", say, done]), ["clean", "", 1]);
    assert.deepEqual(await follow(["suspend", think, done]), ["cut", "", 0]);
    assert.deepEqual(await follow([think, say, done]), [undefined, "answer", 3]);
  }

  // s9. Regression caught: with parallel calls, the first result read as the end of all of them.
  assert.deepEqual(toolUseIds({ content: [{ type: "text", text: "x" }, { type: "tool_use", id: "a" }, { type: "tool_use", id: "b" }] }, "tool_use"), ["a", "b"]);
  assert.deepEqual(toolUseIds({ content: [{ type: "tool_result", tool_use_id: "a" }] }, "tool_result"), ["a"]);

  // t. Regression caught: an incoming event is offered an interface (or a message a new thread), so the router can bypass the origin rule.
  for (const request of agentRouter.requests) {
    const labels = Object.keys(request.criteria);
    if (request.state.type === "message") assert.ok(labels.includes("Spy") && !labels.includes("새 스레드"));
    else assert.ok(!labels.includes("Spy") && labels.includes("새 스레드"));
  }

  // e2. Regression caught: a turn that starts composing and ends without send_message leaves the interface "typing"; or the thread origin address is lost on the way to composing / deliver.
  const seenByComp: [string, unknown][] = [];
  const comp: Interface = {
    name: "Comp", describe: "c",
    addressOf: (event) => (event.payload as { chat: number }).chat,
    deliver(_event, ctx) { seenByComp.push(["deliver", ctx.address]); },
    composing(state, address) { seenByComp.push([state, address]); },
  };
  const compBackend: AgentBackend = {
    async run({ prompt, tools }) {
      tools.startMessage();
      if (prompt.includes("send")) tools.sendMessage("hi");
      return { sessionId: "c1", text: "", usage: {} };
    },
  };
  const dirComp = join(tmp, "durable-comp");
  const compOrch = new Orchestrator({ router: new ScriptedRouter(() => "새 스레드"), interfaces: () => [], builtinInterfaces: [comp], threadHandler: createAgentThread(compBackend), unspecifiedFile: join(dirComp, "u.jsonl"), dataDir: dirComp, log: (m) => logs.push(m) });
  compOrch.start();
  compOrch.submit("Comp", { type: "x", payload: { chat: 5 } });
  await compOrch.idle();
  compOrch.submit("Comp", { type: "x", payload: { chat: 6, note: "send" } });
  await compOrch.idle();
  // A sent message returns the sender's typing (legacy composing(): stop), whether the turn or the delivery gets there first.
  assert.deepEqual(seenByComp.slice(0, 3), [["start", 5], ["stop", 5], ["start", 6]]);
  assert.deepEqual([...seenByComp.slice(3)].sort(), [["deliver", 6], ["stop", 6]]);
  await compOrch.stop();

  // e3. Regression caught: threads sharing one chat switch each other's typing off, mix their drafts up, or keep a resource after their turn.
  {
    const drawn: { kind: string; address: unknown; holders: string[]; texts: unknown[] }[] = [];
    const spec = (kind: string, policy: "shared" | "mux" | "exclusive") => ({ policy, render: (address: unknown, hs: readonly { holder: string; state: unknown }[]) => { drawn.push({ kind, address, holders: hs.map((h) => h.holder), texts: hs.map((h) => h.state) }); } });
    const broker = new ResourceBroker({ log: (m) => logs.push(m) });
    const typingSpec = spec("typing", "shared");
    const ta = broker.handle(ResourceBroker.key("I", 1, "typing"), typingSpec, 1, "A");
    const tb = broker.handle(ResourceBroker.key("I", 1, "typing"), typingSpec, 1, "B");
    ta.use(); tb.use(); ta.use();
    assert.equal(drawn.length, 1); // shared: only the first take draws
    ta.release();
    assert.equal(drawn.length, 1); // B still holds it: stays on
    tb.release();
    assert.deepEqual(drawn.at(-1)?.holders, []);
    drawn.length = 0;
    const draftSpec = spec("draft", "mux");
    const da = broker.handle(ResourceBroker.key("I", 1, "draft"), draftSpec, 1, "A");
    const db = broker.handle(ResourceBroker.key("I", 1, "draft"), draftSpec, 1, "B");
    da.use({ text: "a1" }); db.use({ text: "b1" }); da.use({ text: "a2" });
    assert.deepEqual(drawn.at(-1)?.texts, [{ text: "a2" }, { text: "b1" }]); // mux: each holder's latest, in acquisition order
    broker.releaseAll("A");
    assert.deepEqual(drawn.at(-1)?.texts, [{ text: "b1" }]);
    const exSpec = spec("lock", "exclusive");
    const xa = broker.handle(ResourceBroker.key("I", 0, "lock"), exSpec, 0, "A");
    const xb = broker.handle(ResourceBroker.key("I", 0, "lock"), exSpec, 0, "B");
    await xa.acquire();
    assert.equal(xb.use(), false);
    let bGot = false;
    const waiting = xb.acquire().then(() => { bGot = true; });
    await Promise.resolve();
    assert.equal(bGot, false);
    xa.release();
    await waiting;
    assert.ok(bGot && xb.held() && !xa.held());
    broker.stop();

    // Regression caught: a web chat page showed the progress of every thread sharing its address.
    const web = createWebChat();
    const webBroker = new ResourceBroker({ log: (m) => logs.push(m) });
    const hold = (kind: "typing" | "draft", holder: string) => webBroker.handle(ResourceBroker.key("WebChat", "c", kind), web.iface.resources![kind]!, "c", holder);
    hold("typing", "A").use(); hold("typing", "B").use(); hold("draft", "A").use({ text: "A step" });
    assert.deepEqual(["A", "B", "C"].map((t) => web.composing("c", t)), ["A step", true, false]);
    webBroker.releaseAll("A");
    assert.deepEqual(["A", "B"].map((t) => web.composing("c", t)), [false, true]);
    webBroker.stop();

    // Through the orchestrator: two threads on one Telegram-like chat; A's turn ends while B still writes.
    const seen: string[] = [];
    const shared: Interface = {
      name: "Shared", describe: "s",
      addressOf: (event) => (event.payload as { chat: number }).chat,
      deliver() {},
      resources: {
        typing: { policy: "shared", render: (_a, hs) => { seen.push(`typing:${hs.length}`); } },
        draft: { policy: "mux", render: (_a, hs) => { seen.push(`draft:${hs.map((h) => (h.state as { text: string }).text).join("|")}`); } },
      },
    };
    let releaseB: () => void = () => {};
    const bHeld = new Promise<void>((resolve) => { releaseB = resolve; });
    let gateB: () => void = () => {};
    const bGate = new Promise<void>((resolve) => { gateB = resolve; });
    const sharedBackend: AgentBackend = {
      async run({ prompt, tools }) {
        tools.startMessage();
        tools.progress?.(prompt.includes("\"b\"") ? "B step" : "A step");
        if (prompt.includes("\"b\"")) { releaseB(); await bGate; }
        return { sessionId: prompt.includes("\"b\"") ? "sb" : "sa", text: "", usage: {} };
      },
    };
    const dirSh = join(tmp, "durable-shared");
    const shOrch = new Orchestrator({ router: new ScriptedRouter(() => "새 스레드"), interfaces: () => [], builtinInterfaces: [shared], threadHandler: createAgentThread(sharedBackend), unspecifiedFile: join(dirSh, "u.jsonl"), dataDir: dirSh, log: (m) => logs.push(m) });
    shOrch.start();
    shOrch.submit("Shared", { type: "x", payload: { chat: 1, who: "b" } });
    await bHeld;
    shOrch.submit("Shared", { type: "x", payload: { chat: 1, who: "a" } });
    await until(() => seen.includes("draft:B step|A step") && seen.at(-1) === "draft:B step", "A's turn to end");
    assert.ok(!seen.includes("typing:0")); // B still composes: typing never went off
    assert.equal(shOrch.resources.list().find((r) => r.key.endsWith("typing"))?.holders.length, 1);
    gateB();
    await shOrch.idle();
    assert.ok(seen.includes("typing:0"));
    assert.equal(seen.at(-1), "draft:");
    assert.deepEqual(shOrch.resources.list(), []);
    await shOrch.stop();
  }

  passed = true;
} finally {
  await finish(passed);
}
