// Checks: the terminal loop and the main conversation. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { createConsole } from "../../src/interfaces/console.ts";
import { isChat, ORCHESTRATOR, Orchestrator, splitPurpose } from "../../src/orchestrator/orchestrator.ts";
import { askedHere } from "../../src/panel/log-items.ts";
import { ScriptedRouter } from "../../src/router/scripted.ts";
import { createAgentThread, type AgentBackend } from "../../src/threads/agent-thread.ts";
import { finish, logs, tmp } from "../check-light.ts";

let passed = false;
try {
  // ab. Regression caught: the terminal loop breaks (a message has nowhere to be shown, a follow-up line does not resume the same session, or the router is asked about a message whose origin is known).
  const shown: string[] = [];
  const e2eSessions: (string | undefined)[] = [];
  const e2eBackend: AgentBackend = {
    async run({ sessionId, tools }) {
      e2eSessions.push(sessionId);
      tools.startMessage();
      tools.sendMessage(`answer ${e2eSessions.length}`);
      return { sessionId: sessionId ?? "e2e-s1", text: "ignored", usage: {} };
    },
  };
  const e2eRouter = new ScriptedRouter(({ criteria }) => Object.keys(criteria).find((l) => l.startsWith("thread:")) ?? "새 스레드");
  const dirLoop = join(tmp, "durable-e2e");
  const e2e = new Orchestrator({ router: e2eRouter, interfaces: () => [], builtinInterfaces: [createConsole((s) => shown.push(s))], threadHandler: createAgentThread(e2eBackend), unspecifiedFile: join(dirLoop, "u.jsonl"), dataDir: dirLoop, log: (m) => logs.push(m) });
  e2e.start();
  e2e.submit("Console", { type: "stdin", payload: "first line" });
  await e2e.idle();
  e2e.submit("Console", { type: "stdin", payload: "second line" });
  await e2e.idle();
  const [e2eThread] = e2e.threads.list();
  assert.ok(e2eThread);
  assert.equal(e2e.threads.list().length, 1);
  assert.deepEqual(e2eThread.origin, { interface: "Console" });
  assert.deepEqual(shown, [`[${e2eThread.id}] answer 1\n`, `[${e2eThread.id}] answer 2\n`]);
  assert.deepEqual(e2eSessions, [undefined, "e2e-s1"]);
  assert.equal(e2eRouter.requests.length, 2);
  await e2e.stop();

  // ab2. Regression caught: a feed item was routed into the user's main conversation (it had talked about feeds), where a turn
  // cannot exit and the only way to end it was a message to the user ("."). The router is never offered a main conversation
  // for anything but the user's own chat message.
  const mainRouter = new ScriptedRouter(({ criteria }) => Object.keys(criteria).find((l) => l.startsWith("thread:")) ?? "새 스레드");
  const dirMain = join(tmp, "main-guard");
  let mainId: string | undefined;
  const guarded = new Orchestrator({ router: mainRouter, mainThreads: () => (mainId === undefined ? [] : [mainId]), interfaces: () => [], builtinInterfaces: [createConsole(() => {})], threadHandler: createAgentThread(e2eBackend), unspecifiedFile: join(dirMain, "u.jsonl"), dataDir: dirMain, log: (m) => logs.push(m) });
  guarded.start();
  guarded.submit("Console", { type: "stdin", payload: "hello" });
  await guarded.idle();
  mainId = guarded.threads.list()[0]?.id;
  assert.ok(mainId);
  guarded.submit("Watch", { type: "rss.item", payload: { url: "https://example.com/rss", title: "t", link: "https://example.com/a" } });
  await guarded.idle();
  const lastCriteria = mainRouter.requests.at(-1)?.criteria ?? {};
  assert.ok(!(`thread:${mainId}` in lastCriteria), "a feed item must not be offered the main conversation");
  assert.equal(guarded.threads.list().length, 2);
  await guarded.stop();
  // Regression caught: a notice glued onto a non-main conversation the user's chat opened ("same topic").
  const convRouter = new ScriptedRouter(({ state, criteria }) => (isChat(state) ? "새 스레드" : (Object.keys(criteria).find((l) => l.startsWith("thread:")) ?? "새 스레드")));
  const dirConv = join(tmp, "conv-guard");
  const convo = new Orchestrator({ router: convRouter, interfaces: () => [], builtinInterfaces: [createConsole(() => {})], threadHandler: createAgentThread(e2eBackend), unspecifiedFile: join(dirConv, "u.jsonl"), dataDir: dirConv, log: (m) => logs.push(m) });
  convo.start();
  convo.submit("Console", { type: "webchat.message", payload: { text: "watch this feed" } });
  await convo.idle();
  const convId = convo.threads.list()[0]?.id;
  assert.ok(convId);
  convo.submit("Watch", { type: "rss.item", payload: { url: "https://example.com/rss", title: "t", link: "https://example.com/a" } });
  await convo.idle();
  assert.ok(!(`thread:${convId}` in (convRouter.requests.at(-1)?.criteria ?? {})), "a feed item must not be offered a user conversation");
  await convo.stop();
  // Regression caught: on the web chat a mail thread's question showed only on its own thread page, which the user no longer
  // opens; a chatless thread's message to the user's interface must also land in that interface's main conversation.
  const dirAsk = join(tmp, "main-ask");
  let askMain: string | undefined;
  const asker = new Orchestrator({
    router: new ScriptedRouter(() => "새 스레드"),
    mainConversationOn: (iface) => (iface === "Console" ? askMain : undefined),
    interfaces: () => [],
    builtinInterfaces: [createConsole(() => {})],
    threadHandler: { name: "threads", receive(event, ctx) { if (event.type === "mail.received") ctx.emit({ type: "message", threadId: event.threadId, target: { interface: ORCHESTRATOR }, payload: { text: "archive할까?" } }); } },
    unspecifiedFile: join(dirAsk, "u.jsonl"),
    dataDir: dirAsk,
    log: (m) => logs.push(m),
  });
  asker.start();
  asker.submit("Console", { type: "stdin", payload: "hello" });
  await asker.idle();
  askMain = asker.threads.list()[0]?.id;
  assert.ok(askMain);
  asker.submit("Mail", { type: "mail.received", payload: { id: "m1", subject: "s" } });
  await asker.idle();
  const mailThread = asker.threads.list().find((t) => t.id !== askMain)?.id;
  assert.ok(mailThread);
  const mirrored = asker.threadLog(askMain)?.log.find((e) => e.direction === "out" && (e.event.payload as { text?: unknown }).text === "archive할까?");
  assert.ok(mirrored, "a chatless thread's question must show in the main conversation");
  assert.equal(mirrored.event.threadId, mailThread);
  assert.deepEqual([...askedHere(asker.threadLog(askMain)?.log ?? [], askMain)].sort(), [askMain, mailThread].sort());
  await asker.stop();
  assert.equal(isChat({ type: "batch", payload: { events: [{ type: "discord.message" }] } }), true);
  assert.equal(isChat({ type: "batch", payload: { events: [{ type: "rss.item" }] } }), false);
  // Regression caught: a split-off standing channel (e.g. mail triage) lost its purpose from the router's view once its
  // split event scrolled out of the latest lines, so the events it was opened for were scattered across other threads.
  assert.equal(splitPurpose(JSON.stringify({ title: "Inbox 정리", brief: "\n본 작업: 메일 받은편지함 정리 상시 채널.\n## 맥락\n긴 세부" })), "Inbox 정리 — 본 작업: 메일 받은편지함 정리 상시 채널.");
  assert.equal(splitPurpose("not json"), undefined);
  assert.equal(splitPurpose(JSON.stringify({})), undefined);
passed = true;
} finally {
  await finish(passed);
}
