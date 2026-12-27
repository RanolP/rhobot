// Checks: config. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { askedHere } from "../../src/panel/panel.ts";
import { isChat, ORCHESTRATOR, Orchestrator, splitPurpose } from "../../src/orchestrator/orchestrator.ts";
import { ScriptedRouter } from "../../src/router/scripted.ts";
import { readdir } from "node:fs/promises";
import { resolvePaths } from "../../src/config/paths.ts";
import { addMcpServer, loadSettings, readMcpServers } from "../../src/config/settings.ts";
import { secretsFrom, type SecretStore } from "../../src/config/secrets.ts";
import { createConsole } from "../../src/interfaces/console.ts";
import { parseClaudeChoice } from "../../src/router/claude.ts";
import { evaluate as evaluateRouting, labelOf, type ChooseRecord, type RouteRecord } from "../../src/router/recording.ts";
import { droppable } from "../../src/orchestrator/destinations.ts";
import { Watch } from "../../src/sources/watch.ts";
import { createTelegramDm } from "../../src/interfaces/telegram-dm.ts";
import { createAgentThread, type AgentBackend } from "../../src/threads/agent-thread.ts";
import { tmp, unspecifiedFile, logs, cfgDir, defaultsDir, settingsFile, until, routed, router, finish } from "./fixture.ts";

let passed = false;
try {
  // u. Regression caught: config or data lands in the wrong platform directory (or ignores XDG overrides).
  const home = "/home/u";
  assert.deepEqual(resolvePaths({ platform: "darwin", home: "/Users/u", env: {} }), {
    configDir: "/Users/u/Library/Application Support/rhobot",
    dataDir: "/Users/u/Library/Application Support/rhobot",
  });
  assert.deepEqual(resolvePaths({ platform: "linux", home, env: {} }), { configDir: "/home/u/.config/rhobot", dataDir: "/home/u/.local/share/rhobot" });
  assert.deepEqual(resolvePaths({ platform: "linux", home, env: { XDG_CONFIG_HOME: "/x/c", XDG_DATA_HOME: "/x/d" } }), { configDir: "/x/c/rhobot", dataDir: "/x/d/rhobot" });
  assert.deepEqual(resolvePaths({ platform: "win32", home: "/h", env: { APPDATA: "/ad" } }), { configDir: "/ad/rhobot", dataDir: "/ad/rhobot" });

  // An API-key MCP server: mcp_server_add's bearer_secret lands as an Authorization header read from the keychain with
  // its "Bearer " prefix, and a malformed secret value is still refused.
  {
    const dir = join(tmp, "mcp-add");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "settings.json"), "{}\n");
    await addMcpServer(dir, "k", { url: "https://example.com/mcp", headers: { Authorization: { secret: "k-key", prefix: "Bearer " } } });
    assert.deepEqual((await readMcpServers(dir))["k"], { url: "https://example.com/mcp", headers: { Authorization: { secret: "k-key", prefix: "Bearer " } } });
    await writeFile(join(dir, "settings.json"), JSON.stringify({ mcpServers: { k: { url: "https://example.com/mcp", headers: { A: { secret: "s", extra: 1 } } } } }));
    await assert.rejects(readMcpServers(dir), /must be a string or/);
  }

  // v. Regression caught: first run does not create settings, or a later run overwrites the user's edits; prompts must come from the repo (defaultsDir), never from a copy that goes stale.
  await mkdir(defaultsDir, { recursive: true });
  await writeFile(join(defaultsDir, "routing-prompt.md"), "R0");
  await writeFile(join(defaultsDir, "agent-thread.md"), "A0");
  const first = await loadSettings({ configDir: cfgDir, defaultsDir });
  assert.deepEqual(first.router, { backend: "claude", baseUrl: "https://api.typesafe.ai", model: "haiku", agentModel: "opus" });
  assert.equal(first.prompts.routing, join(defaultsDir, "routing-prompt.md"));
  assert.equal(first.prompts.agentThread, join(defaultsDir, "agent-thread.md"));
  assert.ok(!("prompts" in (JSON.parse(await readFile(settingsFile, "utf8")) as object))); // not written for new settings
  assert.deepEqual(await readdir(cfgDir), ["settings.json"]); // and nothing copied next to it
  await writeFile(join(defaultsDir, "routing-prompt.md"), "R1"); // a product update reaches the next read
  assert.equal(await readFile((await loadSettings({ configDir: cfgDir, defaultsDir })).prompts.routing, "utf8"), "R1");
  await writeFile(settingsFile, JSON.stringify({ router: { backend: "claude", model: "haiku" }, prompts: { agentThread: "mine.md" } }));
  const mixed = await loadSettings({ configDir: cfgDir, defaultsDir }); // a user path overrides its own key only
  assert.equal(mixed.prompts.agentThread, join(cfgDir, "mine.md"));
  assert.equal(mixed.prompts.routing, join(defaultsDir, "routing-prompt.md"));
  await rm(settingsFile);
  await loadSettings({ configDir: cfgDir, defaultsDir });
  const edited = (await readFile(settingsFile, "utf8")).replace("haiku", "haiku-custom");
  await writeFile(settingsFile, edited);
  const second = await loadSettings({ configDir: cfgDir, defaultsDir });
  assert.equal(second.router.model, "haiku-custom");
  assert.equal(await readFile(settingsFile, "utf8"), edited);
  // ai. Regression caught: settings without a telegram section fail to load or turn the telegram interface on.
  await writeFile(settingsFile, JSON.stringify({ router: { backend: "claude", model: "haiku" }, prompts: { routing: "prompts/routing-prompt.md", agentThread: "prompts/agent-thread.md" } }));
  assert.deepEqual((await loadSettings({ configDir: cfgDir, defaultsDir })).telegram, { enabled: false, allowedUserIds: [] });
  // Regression caught: the panel setting is missing from the defaults (enabled on 7333) or accepts a port that cannot listen.
  assert.deepEqual((await loadSettings({ configDir: cfgDir, defaultsDir })).panel, { enabled: true, port: 7333 });
  await writeFile(settingsFile, JSON.stringify({ router: { backend: "claude", model: "haiku" }, prompts: { routing: "prompts/routing-prompt.md", agentThread: "prompts/agent-thread.md" }, panel: { port: 70000 } }));
  await assert.rejects(loadSettings({ configDir: cfgDir, defaultsDir }), /panel\.port/);
  await writeFile(settingsFile, JSON.stringify({ router: { backend: "jev", baseUrl: "u" }, prompts: {} }));
  await assert.rejects(loadSettings({ configDir: cfgDir, defaultsDir }), (e: Error) => e.message.includes(settingsFile) && e.message.includes("router.model"));

  // w. Regression caught: a missing secret is asked on every start, or never stored; no TTY must fail naming the secret.
  const memory = new Map<string, string>();
  const store: SecretStore = { async get(n) { return memory.get(n); }, async set(n, v) { memory.set(n, v); } };
  const asked: string[] = [];
  const secrets = secretsFrom(store, async (n) => { asked.push(n); return "s3cret"; });
  assert.equal(await secrets.require("router-api-key"), "s3cret");
  assert.equal(await secrets.require("router-api-key"), "s3cret");
  assert.deepEqual(asked, ["router-api-key"]);
  await assert.rejects(secretsFrom(store, undefined).require("other-secret"), (e: Error) => e.message.includes("other-secret") && !e.message.includes("s3cret"));
  // Regression caught: a token pasted with terminal line wrapping is stored with spaces/newlines and every API call fails auth.
  assert.equal(await secretsFrom(store, async () => "  sk-ant-oat01-ab\n  cd\r\n ef \t").require("wrapped"), "sk-ant-oat01-abcdef");
  // Regression caught: the missing Claude token error does not tell the user which official command issues it.
  await assert.rejects(secretsFrom(store, undefined).require("claude-code-oauth-token"), (e: Error) => e.message.includes("claude setup-token"));

  // y. Regression caught: a rejected stored token is kept (startup fails forever) or the replacement is stored without being validated.
  const stale = new Map([["claude-code-oauth-token", "old"]]);
  const staleStore: SecretStore = { async get(n) { return stale.get(n); }, async set(n, v) { stale.set(n, v); } };
  const askedY: string[] = [];
  const validY = await secretsFrom(staleStore, async (n) => { askedY.push(n); return "n e\nw"; }).requireValid("claude-code-oauth-token", async (v) => v === "new");
  assert.equal(validY, "new");
  assert.deepEqual(askedY, ["claude-code-oauth-token"]);
  assert.equal(stale.get("claude-code-oauth-token"), "new");

  // z. Regression caught: a rejected new value is stored anyway, or the prompt does not repeat after a bad paste.
  const answers = ["bad", "good"];
  const store2 = new Map([["claude-code-oauth-token", "old"]]);
  const rejectedStore: SecretStore = { async get(n) { return store2.get(n); }, async set(n, v) { store2.set(n, v); } };
  let askCount = 0;
  const got = await secretsFrom(rejectedStore, async () => { askCount++; return answers.shift() ?? ""; }).requireValid("claude-code-oauth-token", async (v) => v === "good");
  assert.equal(got, "good");
  assert.equal(askCount, 2);
  assert.equal(store2.get("claude-code-oauth-token"), "good");

  // aa. Regression caught: with no TTY a rejected token fails silently or without telling the user how to get a new one.
  await assert.rejects(
    secretsFrom(rejectedStore, undefined).requireValid("claude-code-oauth-token", async () => false),
    (e: Error) => e.message.includes("claude-code-oauth-token") && e.message.includes("claude setup-token") && !e.message.includes("good"),
  );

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

  // ab3. Ratchet: patched-on exception rules pile up in the prompts and break the state machine they describe. A prompt may not
  // grow past its budget (adding a rule means deleting or merging another, or raising the budget visibly in the diff), and a
  // budget may not sit far above the text (what a refactor removed cannot quietly come back).
  // Raising a budget is allowed, but every raise since the last state-machine audit is debt: once the growth past the audited
  // sizes passes maxDebt, no layer deploys until the audit (skill state-machine-audit) refactors and records the new audited sizes.
  const budget = JSON.parse(await readFile(new URL("../../config/prompt-budget.json", import.meta.url), "utf8")) as { slack: number; maxDebt: number; files: Record<string, number>; audited: Record<string, number> };
  let debt = 0;
  for (const [file, max] of Object.entries(budget.files)) {
    const size = [...(await readFile(new URL(`../../${file}`, import.meta.url), "utf8"))].length;
    assert.ok(size <= max, `${file} is ${size} chars, over its budget ${max}: delete or merge a rule (refactor) before adding one, or raise the budget in config/prompt-budget.json`);
    assert.ok(max - size <= budget.slack, `${file} is ${size} chars, ${max - size} under its budget ${max}: lower the budget in config/prompt-budget.json to ${size}`);
    const audited = budget.audited[file];
    assert.ok(audited !== undefined, `${file} has no audited size in config/prompt-budget.json`);
    debt += Math.max(0, size - audited);
  }
  assert.ok(debt <= budget.maxDebt, `prompts grew ${debt} chars since the last state-machine audit (limit ${budget.maxDebt}): run the state-machine-audit skill, refactor the patched-on rules away, then set "audited" in config/prompt-budget.json to the new sizes`);

  // ab4. Invariant: a mail.received carries work (record, unsubscribe, archive) even when nothing is worth telling, so the router
  // is never offered Null for it, alone or inside a batch (a prompt line asking the router not to pick Null was the rejected way).
  assert.equal(droppable({ type: "mail.received", payload: {} }), false);
  assert.equal(droppable({ type: "batch", payload: { events: [{ type: "rss.item" }, { type: "mail.received" }] } }), false);
  assert.equal(droppable({ type: "batch", payload: { events: [{ type: "rss.item" }] } }), true);
  assert.equal(droppable({ type: "rss.item", payload: {} }), true);

  // ac. Regression caught: a label the router invented is accepted and the event is sent to a destination that does not exist.
  assert.equal(parseClaudeChoice({ choice: "Console" }, ["Console", "Null"]), "Console");
  assert.equal(parseClaudeChoice(" Null \n", ["Console", "Null"]), "Null");
  assert.throws(() => parseClaudeChoice({ choice: "Nowhere" }, ["Console", "Null"]), /Nowhere/);

  // Regression caught: a message a code rule put in the main conversation cannot be labeled as misrouted (no router choice), or its label breaks route_eval.
  {
    const at = "2026-01-01T00:00:00.000Z";
    const state = { id: "e2", type: "t", source: "s", payload: {} } as unknown as ChooseRecord["state"];
    const records: RouteRecord[] = [
      { kind: "dispatch", id: "d1", at, eventId: "e1", type: "telegram.message", source: "TelegramDM", via: "rule", destination: "thread:main" },
      { kind: "dispatch", id: "d2", at, eventId: "e1", type: "telegram.message", source: "TelegramDM", via: "front", destination: "thread:main" },
      { kind: "choose", id: "c2", at, stateId: "e2", stateType: "t", state, criteria: { "thread:a": "", Null: "" }, choice: "Null", ms: 1 },
      { kind: "dispatch", id: "d3", at, eventId: "e2", type: "t", source: "s", via: "router", destination: "sink:Null" },
    ];
    const ruled = labelOf(records, { ref: "e1", expected: "thread:other", why: "w" });
    assert.deepEqual(ruled, { kind: "label", stateId: "e1", recorded: "thread:main", expected: "thread:other", why: "w" });
    assert.throws(() => labelOf(records, { ref: "e1", expected: "the other one", why: "w" }), /thread:<id>/);
    assert.throws(() => labelOf(records, { ref: "e9", expected: "Null", why: "w" }), /no placement recorded/);
    const chosen = labelOf(records, { ref: "e2", expected: "thread:a", why: "w" });
    assert.equal(chosen.chooseId, "c2", "a routed event keeps its link to the router's choice");
    assert.throws(() => labelOf(records, { ref: "e2", expected: "thread:other", why: "w" }), /options the router saw/);
    const labeled: RouteRecord[] = [...records, { ...ruled, id: "l1", at, by: "main" }, { ...chosen, id: "l2", at, by: "x" }];
    const result = await evaluateRouting(labeled, { choose: async () => ({ choice: "thread:a" }) }, "live", { labels: 1, regressions: 5 });
    assert.deepEqual([result.fixed, result.kept], ["1/1", "0/0"], "a label without a router choice is not a case");
  }

  // ad. Regression caught: a legacy settings file (no "backend", jev model name) makes claude request a jev model.
  await writeFile(settingsFile, JSON.stringify({ router: { baseUrl: "https://x", model: "jev-latest" }, prompts: { routing: "prompts/routing-prompt.md", agentThread: "prompts/agent-thread.md" } }));
  assert.deepEqual((await loadSettings({ configDir: cfgDir, defaultsDir })).router, { backend: "claude", baseUrl: "https://x", model: "haiku", agentModel: "opus" });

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
  await new Promise((resolve) => setTimeout(resolve, 20));
  const afterStop = actions.length;
  await new Promise((resolve) => setTimeout(resolve, 60));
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
