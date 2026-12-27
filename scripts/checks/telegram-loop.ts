// Checks: a Telegram chat from poll to answer. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { createConsole } from "../../src/interfaces/console.ts";
import { createTelegramDm } from "../../src/interfaces/telegram-dm.ts";
import { Orchestrator } from "../../src/orchestrator/orchestrator.ts";
import { ScriptedRouter } from "../../src/router/scripted.ts";
import { createAgentThread, type AgentBackend } from "../../src/threads/agent-thread.ts";
import { finish, logs, tmp, until } from "../check-light.ts";

let passed = false;
try {
  // ae. Regression caught: a stranger's DM becomes an event, is told its id more than once, or an allowed DM is lost.
  const sent: { chat_id: number; text: string }[] = [];
  const actions: { chat_id: number; action: string }[] = [];
  const order: string[] = [];
  let actionsFail = false;
  const offsets: number[] = [];
  let pending: { update_id: number; message: { chat: { id: number }; from: { id: number }; text: string } }[] = [
    { update_id: 1, message: { chat: { id: 100 }, from: { id: 7 }, text: "hi" } },
    { update_id: 2, message: { chat: { id: 200 }, from: { id: 8 }, text: "let me in" } },
    { update_id: 3, message: { chat: { id: 200 }, from: { id: 8 }, text: "again" } },
  ];
  const fakeTelegram = (async (url: string | URL | Request, init?: RequestInit) => {
    const method = String(url).split("/").pop();
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (method === "getUpdates") {
      offsets.push(body.offset);
      return new Response(JSON.stringify({ ok: true, result: pending.filter((u) => u.update_id >= body.offset) }));
    }
    if (method === "sendChatAction") {
      if (actionsFail) return new Response("action refused", { status: 400, statusText: "Bad Request" });
      actions.push(body);
      order.push(method);
    }
    if (method === "sendMessage") {
      sent.push(body);
      order.push(method);
    }
    return new Response(JSON.stringify({ ok: true, result: {} }));
  }) as typeof fetch;
  const tgState = join(tmp, "tg", "state.json");
  const submitted: { source: string; type: string; payload: unknown }[] = [];
  const submitTg = (source: string, input: { type: string; payload?: unknown }) => { submitted.push({ source, type: input.type, payload: input.payload }); };
  const tg = createTelegramDm({ token: "TOKEN", allowedUserIds: [7], stateFile: tgState, fetch: fakeTelegram, log: (m) => logs.push(m) });
  await tg.pollOnce(submitTg);
  assert.deepEqual(submitted, [{ source: "TelegramDM", type: "telegram.message", payload: { chatId: 100, userId: 7, text: "hi" } }]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.chat_id, 200);
  assert.ok(sent[0]?.text.includes("8"));
  logs.splice(0, logs.length, ...logs.filter((m) => !m.startsWith("telegram: ignoring user")));

  // af. Regression caught: a restart re-submits already handled Telegram messages (state offset not saved or not used).
  const tgRestarted = createTelegramDm({ token: "TOKEN", allowedUserIds: [7], stateFile: tgState, fetch: fakeTelegram, log: (m) => logs.push(m) });
  await tgRestarted.pollOnce(submitTg);
  assert.equal(offsets.at(-1), 4);
  assert.equal(submitted.length, 1);

  // ag. Regression caught: a long message is cut off or rejected by Telegram's 4096-character limit, or goes to a chat other than its address.
  sent.length = 0;
  await tg.iface.deliver({ id: "t1", type: "message", source: "AgentThread", payload: { text: "a".repeat(5000) }, createdAt: "" }, { attempt: 1, address: 100 });
  assert.deepEqual(sent.map((m) => [m.chat_id, m.text.length]), [[100, 4096], [100, 904]]);

  // ag2. Regression caught: the react tool passes a Telegram message id as a digit string ("2846") and the reaction is refused instead of sent.
  const reactions: Record<string, unknown>[] = [];
  const tgReact = createTelegramDm({ token: "TOKEN", allowedUserIds: [7], stateFile: join(tmp, "tg", "react.json"), log: (m) => logs.push(m), fetch: (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).endsWith("/setMessageReaction")) reactions.push(JSON.parse(String(init?.body ?? "{}")));
    return new Response(JSON.stringify({ ok: true, result: true }));
  }) as typeof fetch });
  await tgReact.iface.deliver({ id: "r-str", type: "reaction", source: "AgentThread", payload: { messageId: "2846", emoji: "👌" }, createdAt: "" }, { attempt: 1, address: 100 });
  await tgReact.iface.deliver({ id: "r-num", type: "reaction", source: "AgentThread", payload: { messageId: 2847, emoji: "👌" }, createdAt: "" }, { attempt: 1, address: 100 });
  assert.deepEqual(reactions.map((r) => r["message_id"]), [2846, 2847]);
  await assert.rejects(async () => tgReact.iface.deliver({ id: "r-bad", type: "reaction", source: "AgentThread", payload: { messageId: "abc", emoji: "👌" }, createdAt: "" }, { attempt: 1, address: 100 }));

  // ah. Regression caught: telegram.message -> new thread (one router call) -> start_message/send_message -> typing action then the message in the same chat breaks, or costs an extra router call.
  sent.length = 0;
  actions.length = 0;
  order.length = 0;
  pending = [{ update_id: 10, message: { chat: { id: 555 }, from: { id: 7 }, text: "question" } }];
  const tgLoop = createTelegramDm({ token: "TOKEN", allowedUserIds: [7], stateFile: join(tmp, "tg", "loop.json"), fetch: fakeTelegram, log: (m) => logs.push(m) });
  const tgBackend: AgentBackend = {
    async run({ tools }) {
      tools.startMessage();
      tools.sendMessage("the answer");
      return { sessionId: "tg-s1", text: "not sent", usage: {} };
    },
  };
  const tgRouter = new ScriptedRouter(() => "새 스레드");
  const dirTg = join(tmp, "durable-tg");
  const tgOptions = { router: tgRouter, interfaces: () => [], builtinInterfaces: [tgLoop.iface], threadHandler: createAgentThread(tgBackend), unspecifiedFile: join(dirTg, "u.jsonl"), dataDir: dirTg, log: (m: string) => logs.push(m) };
  const tgOrch = new Orchestrator(tgOptions);
  tgOrch.start();
  await tgLoop.pollOnce((source, input) => tgOrch.submit(source, input));
  await tgOrch.idle();
  assert.deepEqual(order, ["sendChatAction", "sendMessage"]);
  assert.deepEqual(actions, [{ chat_id: 555, action: "typing" }]);
  assert.deepEqual(sent, [{ chat_id: 555, text: "the answer", parse_mode: "HTML" }]);
  assert.equal(tgRouter.requests.length, 1);
  const [tgThread] = tgOrch.threads.list();
  assert.ok(tgThread);
  await tgOrch.stop();

  // ai2. Regression caught: a thread's origin (interface and chat address) is forgotten across a restart, so its messages lose their destination.
  assert.deepEqual(new Orchestrator(tgOptions).threads.origin(tgThread.id), { interface: "TelegramDM", address: 555 });

  // aj. Regression caught: the typing action is sent once only (it fades after ~5 s), or keeps repeating after stop.
  actions.length = 0;
  const tgTyping = createTelegramDm({ token: "TOKEN", allowedUserIds: [7], stateFile: join(tmp, "tg", "typing.json"), fetch: fakeTelegram, log: (m) => logs.push(m), typingIntervalMs: 10 });
  const tgTypingRes = tgTyping.iface.resources?.["typing"];
  assert.ok(tgTypingRes);
  const holding = { holder: "t", state: undefined, since: 0, used: 0 };
  tgTypingRes.render(9, [holding]);
  await until(() => actions.length >= 3, "typing action to repeat");
  tgTypingRes.render(9, []);
  await new Promise((resolve) => setImmediate(resolve));
  const afterStop = actions.length;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(actions.length, afterStop);
  assert.ok(actions.every((a) => a.chat_id === 9 && a.action === "typing"));

  // am. Regression caught: a failing sendChatAction aborts the turn or is swallowed without a log line.
  actionsFail = true;
  tgTypingRes.render(9, [holding]);
  await until(() => logs.some((m) => m.startsWith("telegram: sendChatAction failed")), "failure log");
  tgTypingRes.render(9, []);
  assert.ok(logs.some((m) => m.startsWith("telegram: sendChatAction failed") && m.includes("400") && m.includes("action refused")));
  logs.splice(0, logs.length, ...logs.filter((m) => !m.startsWith("telegram: sendChatAction failed")));
  actionsFail = false;

  // b2. Regression caught: a thread created by an observer (non-interface source) sends its message nowhere, or the router is not asked among the interfaces.
  const shownB2: string[] = [];
  const b2Backend: AgentBackend = {
    async run({ tools }) { tools.startMessage(); tools.sendMessage("from observer thread"); return { sessionId: "b2", text: "", usage: {} }; },
  };
  const b2Router = new ScriptedRouter(({ state }) => (state.type === "message" ? "Console" : "새 스레드"));
  const dirB2 = join(tmp, "durable-b2");
  const b2 = new Orchestrator({ router: b2Router, interfaces: () => [], builtinInterfaces: [createConsole((s) => shownB2.push(s)), tgLoop.iface], threadHandler: createAgentThread(b2Backend), unspecifiedFile: join(dirB2, "u.jsonl"), dataDir: dirB2, log: (m) => logs.push(m) });
  b2.start();
  b2.submit("usage-observer", { type: "usage.high" });
  await b2.idle();
  const [b2Thread] = b2.threads.list();
  assert.ok(b2Thread);
  assert.deepEqual(b2Thread.origin, { interface: "Orchestrator" });
  assert.deepEqual(shownB2, [`[${b2Thread.id}] from observer thread\n`]);
  const messageRequest = b2Router.requests.find((r) => r.state.type === "message");
  assert.deepEqual(Object.keys(messageRequest?.criteria ?? {}).sort(), ["Console", "TelegramDM", "Unspecified", "Null", `thread:${b2Thread.id}`].sort());
  await b2.stop();
  tgTyping.stop();
passed = true;
} finally {
  await finish(passed);
}
