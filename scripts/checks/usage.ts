// Checks: usage. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import { Orchestrator } from "../../src/orchestrator/orchestrator.ts";
import { ScriptedRouter } from "../../src/router/scripted.ts";
import { loadSettings } from "../../src/config/settings.ts";
import { createConsole } from "../../src/interfaces/console.ts";
import { createTokenUsageObserver } from "../../src/observers/token-usage.ts";
import { bandOf, createBudget } from "../../src/observers/budget.ts";
import { summarizeToolCalls } from "../../src/observers/tool-calls.ts";
import { parseAt } from "../../src/scheduler/scheduler.ts";
import { limitResumeAt, modelUnsupported, PLAN_WAIT, planLifted, RESUME_LEAD, resumeChain, resumeWaiting, transientExhausted } from "../../src/observers/limit-resume.ts";
import { usageResetAt } from "../../src/threads/gemini-app-usage.ts";
import { continuationDelta, geminiAppBackend, shrinkOld,trim as trimTranscript, type Message } from "../../src/threads/gemini-app-backend.ts";
import { Scheduler, type Schedule } from "../../src/scheduler/scheduler.ts";
import { askPayload, Requests } from "../../src/requests/requests.ts";
import { parseAnswer } from "../../src/interfaces/console.ts";
import { createTelegramDm, telegramStickers } from "../../src/interfaces/telegram-dm.ts";
import { createDiscordDm } from "../../src/interfaces/discord-dm.ts";
import { resultSize, ToolImage, ToolParts, toolResult } from "../../src/threads/tool-result.ts";
import { toolCatalog, type ToolDeps } from "../../src/threads/tools.ts";
import { CONTINUE_EVENT, CONTINUE_PROMPT, createAgentThread, type AgentBackend, type AgentTools } from "../../src/threads/agent-thread.ts";
import { parseReviewBlock } from "../../src/code/code-tasks.ts";
import { tmp, unspecifiedFile, logs, cfgDir, defaultsDir, settingsFile, until, router, finish } from "./fixture.ts";

let passed = false;
try {
  // Usage observer scenario: a fake backend that reports its context usage; the agent hands off when it receives usage.threshold.
  const usageScenario = async (name: string, report: { usedTokens?: number; contextWindow?: number }) => {
    const sessions: string[] = [];
    let created = 0;
    const backend: AgentBackend = {
      async run({ prompt, sessionId, tools }) {
        const id = sessionId ?? `${name}-s${++created}`;
        sessions.push(id);
        if (prompt.includes("usage.threshold")) tools.handoff("handoff document");
        return { sessionId: id, text: "", usage: {}, ...report };
      },
    };
    const router = new ScriptedRouter(({ state }) => {
      // usage.threshold names its thread, so it must reach it without the router (a prompt rule did this before).
      assert.notEqual(state.type, "usage.threshold", "usage.threshold went to the router");
      const [open] = orch.threads.list();
      return open === undefined ? "새 스레드" : `thread:${open.id}`;
    });
    const dir = join(tmp, `usage-${name}`);
    const raised: { state: { type: string; payload?: unknown } }[] = [];
    const observer = createTokenUsageObserver({ threshold: 0.7, submit: (s, i) => { if (i.type === "usage.threshold") raised.push({ state: i }); orch.submit(s, i); }, log: (m) => logs.push(m) });
    const orch: Orchestrator = new Orchestrator({ router, interfaces: () => [], builtinInterfaces: [createConsole(() => {})], threadHandler: createAgentThread(backend, { onUsage: (r) => observer.report(r) }), unspecifiedFile: join(dir, "u.jsonl"), dataDir: dir, log: (m) => logs.push(m) });
    orch.start();
    orch.submit("Console", { type: "stdin", payload: "hello" });
    await orch.idle();
    const usageRequests = () => raised;
    return { orch, sessions, usageRequests };
  };

  // ao. Regression caught: 75% of the window raises no usage.threshold, the router does not send it to the thread, or the agent's handoff does not start a new session.
  const ao = await usageScenario("ao", { usedTokens: 75, contextWindow: 100 });
  const [aoThread] = ao.orch.threads.list();
  assert.ok(aoThread);
  assert.equal(ao.usageRequests().length, 1);
  assert.deepEqual(ao.usageRequests()[0]?.state.payload, { threadId: aoThread.id, sessionId: "ao-s1", ratio: 0.75 });
  assert.deepEqual(ao.sessions, ["ao-s1", "ao-s1"]); // the event reached the same thread's session, where the agent handed off
  assert.equal(ao.orch.threads.session(aoThread.id)?.sessionId, undefined);
  assert.equal(ao.orch.threads.session(aoThread.id)?.handoff, "handoff document");
  assert.deepEqual(aoThread.origin, { interface: "Console" });
  // ap. Regression caught: the same backend session reporting 75% again raises a second event (the agent would hand off repeatedly), or the session after a handoff is never observed again.
  assert.equal(ao.usageRequests().length, 1); // the handoff turn itself reported ao-s1 at 75% again
  ao.orch.submit("Console", { type: "stdin", payload: "next" });
  await ao.orch.idle();
  assert.equal(ao.sessions[2], "ao-s2"); // handoff changed the session id
  assert.equal(ao.usageRequests().length, 2);
  assert.equal((ao.usageRequests()[1]?.state.payload as { sessionId: string }).sessionId, "ao-s2");
  await ao.orch.stop();
  // ao2. Regression caught: after the agent's own handoff the new session waited for the next outside event, so the work the
  // document handed over (its next steps) stalled until the user wrote again.
  {
    const hcPrompts: { prompt: string; sessionId?: string }[] = [];
    let hcCreated = 0;
    const hcBackend: AgentBackend = {
      async run({ prompt, sessionId, tools }) {
        hcPrompts.push({ prompt, ...(sessionId === undefined ? {} : { sessionId }) });
        const id = sessionId ?? `hc-s${++hcCreated}`;
        if (prompt.includes("usage.threshold")) tools.handoff("HC-DOC: next step G9", prompt.includes("other-agent") ? "heavier" : undefined, prompt.includes("only-waits") ? "the deploy result" : undefined);
        return { sessionId: id, text: "", usage: {} };
      },
    };
    const hcDir = join(tmp, "handoff-continue");
    const hcRouter = new ScriptedRouter(() => { const [open] = hcOrch.threads.list(); return open === undefined ? "새 스레드" : `thread:${open.id}`; });
    const hcOrch: Orchestrator = new Orchestrator({ router: hcRouter, interfaces: () => [], builtinInterfaces: [createConsole(() => {})], threadHandler: createAgentThread(hcBackend, { continueAfterHandoff: (threadId) => hcOrch.submit("HandoffContinue", { type: CONTINUE_EVENT, threadId, payload: {} }) }), unspecifiedFile: join(hcDir, "u.jsonl"), dataDir: hcDir, log: (m) => logs.push(m) });
    hcOrch.start();
    hcOrch.submit("Console", { type: "stdin", payload: "hello" });
    await hcOrch.idle();
    const [hcThread] = hcOrch.threads.list();
    assert.ok(hcThread);
    hcOrch.submit("UsageObserver", { type: "usage.threshold", threadId: hcThread.id, payload: { threadId: hcThread.id, ratio: 0.9 } });
    await hcOrch.idle();
    const hcLast = hcPrompts.at(-1);
    assert.equal(hcPrompts.length, 3, "the handoff did not start the new session at once");
    assert.equal(hcLast?.sessionId, undefined);
    assert.ok(hcLast?.prompt.includes("HC-DOC: next step G9") && hcLast.prompt.includes(CONTINUE_PROMPT), "the continue turn lacks the document or the continue prompt");
    // Regression caught: a handoff whose next steps all wait on an outside event still started a session that only read the
    // document and ended. It sleeps, and the awaited event starts the new session from the document.
    const threshold = (note: string) => hcOrch.submit("UsageObserver", { type: "usage.threshold", threadId: hcThread.id, payload: { threadId: hcThread.id, note } });
    threshold("only-waits");
    await hcOrch.idle();
    assert.equal(hcPrompts.length, 4, "a handoff that only waits started a session");
    hcOrch.submit("Deploy", { type: "deploy.succeeded", threadId: hcThread.id, payload: { sha: "abc" } });
    await hcOrch.idle();
    assert.equal(hcPrompts.length, 5);
    assert.equal(hcPrompts[4]?.sessionId, undefined);
    assert.ok(hcPrompts[4]?.prompt.includes("HC-DOC: next step G9") && hcPrompts[4].prompt.includes("deploy.succeeded"), "the awaited event did not start from the document");
    threshold("only-waits other-agent");
    await hcOrch.idle();
    assert.equal(hcPrompts.length, 7, "a handoff to another agent must start it at once");
    await hcOrch.stop();
  }
  // aq. Regression caught: 65% (below observer.usageThreshold 0.7) raises an event.
  const aq = await usageScenario("aq", { usedTokens: 65, contextWindow: 100 });
  assert.equal(aq.usageRequests().length, 0);
  await aq.orch.stop();
  // ar. Regression caught: a report without contextWindow raises an event, or goes unlogged.
  const ar = await usageScenario("ar", { usedTokens: 90 });
  assert.equal(ar.usageRequests().length, 0);
  assert.ok(logs.some((m) => m.startsWith("token-usage: thread") && m.includes("not observed")));
  logs.splice(0, logs.length, ...logs.filter((m) => !m.startsWith("token-usage:")));
  await ar.orch.stop();
  // ara. Regression caught: on a 1M window a session at 250k tokens (25%) raises nothing, so busy main conversations grow to 700k per turn before handing off.
  {
    const got: unknown[] = [];
    const capped = createTokenUsageObserver({ threshold: 0.7, maxTokens: 200_000, submit: (_s, i) => got.push(i.payload), log: () => {} });
    capped.report({ threadId: "t", sessionId: "s", usedTokens: 150_000, contextWindow: 1_000_000 });
    assert.equal(got.length, 0);
    capped.report({ threadId: "t", sessionId: "s", usedTokens: 250_000, contextWindow: 1_000_000 });
    assert.equal(got.length, 1);
  }

  // arb. Regression caught: the [budget] line shows on every turn (noise, tokens) or never after a band change, a new low share alone
  // adds a line, utilization in 0-1 or 0-100 is misread, or AgentThread does not append the line to the event prompt.
  const bud = createBudget({ timeZone: "Asia/Seoul", now: () => Date.parse("2026-12-04T03:00:00Z") });
  assert.equal(bud.line("s1", 0.3), undefined); // everything in band 0: no line
  {
    // A half-full session that sat past the cache lifetime gets a line even with no band change (cheapest point to hand off).
    const cold = createBudget({ timeZone: "Asia/Seoul", now: () => Date.parse("2026-12-04T03:00:00Z") });
    assert.match(cold.line("c1", 0.6) ?? "", /^\[budget\] ctx 60%$/);
    assert.equal(cold.line("c1", 0.6, 60_000), undefined); // warm: same band, no line
    assert.match(cold.line("c1", 0.6, 12 * 60_000) ?? "", /ctx 60% \(idle 12m, cache cold\)/);
    assert.equal(cold.line("c2", 0.3, 60 * 60_000), undefined); // a small context re-read is cheap: no nudge
  }
  bud.rateLimit({ rateLimitType: "five_hour", utilization: 0.2, resetsAt: Date.parse("2026-12-04T05:00:00Z") / 1000, status: "allowed" });
  assert.equal(bud.line("s1", 0.3), undefined); // a new share, still band 0
  assert.equal(bud.line("s1", 0.55), "[budget] ctx 55% · 5h 20% (resets 14:00)");
  assert.equal(bud.line("s1", 0.6), undefined); // same band
  bud.rateLimit({ rateLimitType: "five_hour", utilization: 92, status: "allowed_warning" });
  assert.equal(bud.line("s1", 0.6), "[budget] ctx 60% · 5h 92% (allowed_warning)");
  bud.rateLimit({ rateLimitType: "seven_day", utilization: 0.5, resetsAt: Date.parse("2026-12-08T00:00:00Z") });
  assert.equal(bud.line("s1", 0.6), "[budget] ctx 60% · 5h 92% (allowed_warning) · 7d 50% (resets 12-08 09:00)");
  assert.equal(bud.line("s2", undefined), "[budget] 5h 92% (allowed_warning) · 7d 50% (resets 12-08 09:00)"); // another session has seen nothing yet
  bud.rateLimit({ rateLimitType: "seven_day", utilization: Number.NaN });
  assert.equal(bud.line("s1", 0.6), undefined); // a broken report changes nothing
  {
    const block = (json: string) => `review text\n\`\`\`rhobot-review\n${json}\n\`\`\`\n`;
    assert.deepEqual(parseReviewBlock("looks fine, ship"), { verdict: "unrecorded", reason: "no rhobot-review block" });
    assert.equal(parseReviewBlock(block("{oops")).verdict, "unrecorded");
    assert.equal(parseReviewBlock(block('{"verdict":"ship","findings":[{"class":"finding","severity":"high"}]}')).verdict, "unrecorded");
    assert.equal(parseReviewBlock(block('{"verdict":"incomplete","findings":[]}')).verdict, "unrecorded");
    assert.deepEqual(parseReviewBlock(block('{"verdict":"ship_after_fixes","findings":[{"class":"finding","severity":"medium"},{"class":"finding","severity":"high"},{"class":"candidate","severity":"critical"}]}')), { verdict: "ship_after_fixes", findings: 2, candidates: 1, worst: "high" });
    assert.deepEqual(parseReviewBlock(block('{"verdict":"ship","findings":[]}')), { verdict: "ship", findings: 0, candidates: 0 });
  }
  {
    const now = Date.parse("2026-12-07T10:00:00Z");
    const reset = Date.parse("2026-12-07T12:00:00Z");
    assert.equal(limitResumeAt(new Error("agent run failed (error): network down"), [], now), undefined);
    assert.equal(limitResumeAt(new Error(`Claude AI usage limit reached|${reset / 1000}`), [], now), reset + 120_000);
    assert.equal(limitResumeAt(new Error("You've hit your limit"), [{ percent: 100, resetsAt: new Date(reset).toISOString() }, { percent: 40, resetsAt: "2026-12-09T00:00:00Z" }], now), reset + 120_000);
    assert.equal(limitResumeAt(new Error("usage limit reached"), [], now), now + 30 * 60_000);
    // Regression caught: the weekly wording was no known limit, so every turn it cut was dropped instead of resumed; and its
    // window still read 99% when it refused, so the reset was unknown and three short retries gave up days early.
    const weekly = new Error("agent run failed (success): You've hit your weekly limit · resets Dec 7 at 9pm (Asia/Seoul)");
    assert.equal(limitResumeAt(weekly, [{ type: "seven_day", percent: 99, resetsAt: new Date(reset).toISOString(), status: "allowed_warning" }, { type: "five_hour", percent: 20, resetsAt: "2026-12-07T14:00:00Z" }], now), reset + 120_000);
    // Regression caught: every event a long limit cuts gets its own resume, and all of them wake at the reset together.
    assert.equal(resumeWaiting([{ text: `${PLAN_WAIT}${RESUME_LEAD}(재시도 1/3). 끊긴 요청: x`, next: "2026-12-07T21:02:00+09:00" }]), true);
    assert.equal(resumeWaiting([{ text: "아침 정리", next: "2026-12-08T09:00:00+09:00" }]), false);
    assert.deepEqual(resumeChain(`schedule.fired: ${PLAN_WAIT}${RESUME_LEAD}(재시도 2/3). 끊긴 요청: code.done. recall로 그 요청과 직전 대화를 읽고`), { attempt: 2, original: "code.done" });
    // Regression caught: the user resets the plan early and the cut turns still wait for the old reset, days away.
    assert.equal(planLifted([{ percent: 1, status: "allowed" }]), true);
    assert.equal(planLifted([{ percent: 1, status: "allowed" }, { percent: 100, status: "rejected" }]), false);
    assert.equal(planLifted([{ percent: 99, status: "allowed_warning" }]), false);
    assert.equal(planLifted([]), false);
    // A model the account is not offered is no limit to wait out: it is set aside and the thread moves on.
    assert.equal(modelUnsupported(new Error("The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account.")), true);
    assert.equal(modelUnsupported(new Error("usage limit reached")), false);
    // A Gemini outage that outlasts its retries moves the thread off the model instead of dropping every new event on it.
    const outage = new Error("Gemini app 504: NATIVE_TURN_TIMEOUT Native response failed verification");
    const { attempt: outageAttempt } = resumeChain(`[실제 원인: 사용 한도가 아니라 모델 일시 오류 x] ${RESUME_LEAD}(재시도 2/2). 끊긴 요청: mail.received. recall로 그 요청과 직전 대화를 읽고, 이어서 처리해라.`);
    assert.equal(transientExhausted(outage, outageAttempt), true);
    assert.equal(transientExhausted(outage, 0), false);
    // A downgrade rejection repeats on every retry: the first one already moves the thread.
    assert.equal(transientExhausted(new Error("Gemini app 502: MODEL_DOWNGRADE_REJECTED Native response failed verification"), 0), true);
    assert.equal(transientExhausted(new Error("Gemini app 502: upstream unavailable"), 0), false);
    assert.equal(transientExhausted(new Error("usage limit reached"), 5), false);
    assert.equal(limitResumeAt(new Error("The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account."), [], now), undefined);
    // A Gemini app limit carries the usage report's reset, and never borrows Claude's windows.
    assert.equal(limitResumeAt(new Error(`Gemini app 429: NATIVE_QUOTA_EXHAUSTED (resets x)|${reset}`), [], now), reset + 120_000);
    assert.equal(limitResumeAt(new Error("Gemini app 429: NATIVE_QUOTA_EXHAUSTED"), [{ percent: 100, resetsAt: new Date(reset).toISOString() }], now), now + 30 * 60_000);
    // An unknown reset backs off per resume; a failed resume is read as a chain, not nested again.
    assert.equal(limitResumeAt(new Error("usage limit reached"), [], now, 2), now + 120 * 60_000);
    assert.deepEqual(resumeChain("webchat.message: 왜 멈추냐"), { attempt: 0, original: "webchat.message: 왜 멈추냐" });
    const once = `schedule.fired: ${RESUME_LEAD}(재시도 1/3). 끊긴 요청: webchat.message: 왜 멈추냐. recall로 그 요청과 직전 대화를 읽고, 이어서 처리해라.`;
    assert.deepEqual(resumeChain(once), { attempt: 1, original: "webchat.message: 왜 멈추냐" });
    // Resumes no longer nest, so the count comes from the number each one names.
    assert.deepEqual(resumeChain(once.replace("1/3", "3/3")), { attempt: 3, original: "webchat.message: 왜 멈추냐" });
    const nested = `schedule.fired: ${RESUME_LEAD}. 끊긴 요청: schedule.fired: ${RESUME_LEAD}. 끊긴 요청: webchat.message: 임베딩?. recall로 그 요청과 직전…. recall로 그 요청과 직전 대화를 읽고`;
    assert.deepEqual(resumeChain(nested), { attempt: 2, original: "webchat.message: 임베딩?" });
    const rows = [{ label: "Pro", percent: 100, refreshAt: new Date(reset).toISOString() }, { label: "Weekly", percent: 40, refreshAt: "2026-12-10T00:00:00Z" }, { label: "Old", percent: 100, refreshAt: "2026-12-07T09:00:00Z" }];
    assert.equal(usageResetAt(rows, now), reset);
    assert.equal(usageResetAt([{ label: "Weekly", percent: 40, refreshAt: "2026-12-10T00:00:00Z" }], now), undefined);
    // "Insufficient" refuses below 100%: the most-used pool binds, not the roomy weekly one.
    const short = [{ label: "Current", percent: 91, refreshAt: new Date(reset).toISOString() }, { label: "Weekly", percent: 13, refreshAt: "2026-12-10T00:00:00Z" }];
    assert.equal(usageResetAt(short, now, true), reset);
    assert.equal(usageResetAt(short, now), undefined);
    // Earlier turns' tool results go out cut short; the current turn's stay whole.
    const big = "x".repeat(5000);
    const sent = shrinkOld([
      { role: "user", content: "a" }, { role: "tool", tool_call_id: "1", content: big },
      { role: "user", content: "b" }, { role: "tool", tool_call_id: "2", content: big },
    ]);
    assert.ok(sent[1]!.content!.length < 2000);
    assert.equal(sent[3]!.content, big);
    // Regression caught: a Gemini turn is never told today's date, so it searches and answers as of its training data.
    {
      const bodies: { messages: Message[] }[] = [];
      const gemini = geminiAppBackend({
        sessionsDir: join(tmp, "gemini-now"), systemPromptFile: fileURLToPath(new URL("../../config/agent-thread.md", import.meta.url)), deps: {} as ToolDeps,
        fetch: async () => (async (_url: unknown, init?: RequestInit) => {
          bodies.push(JSON.parse(String(init?.body)) as { messages: Message[] });
          return new Response(JSON.stringify({ choices: [{ message: { content: "" } }] }));
        }) as typeof fetch,
      });
      await gemini.run({ threadId: "t", prompt: "[event e1] x", tools: {} as AgentTools });
      assert.match(String(bodies[0]?.messages.at(-1)?.content), /^\[현재 시각 \d{4}-\d\d-\d\d \d\d:\d\d KST\]\n\[event e1\] x$/);
    }
    // A continued conversation gets only what followed its handle, and only while the prompt and tools are the same.
    const conv: Message[] = [{ role: "user", content: "a" }, { role: "assistant", content: null, tool_calls: [] }, { role: "tool", tool_call_id: "1", content: "r" }];
    assert.deepEqual(continuationDelta(conv, { upto: 2, key: "k" }, "k"), [conv[2]]);
    assert.equal(continuationDelta(conv, { upto: 2, key: "k" }, "other"), undefined);
    assert.equal(continuationDelta(conv, { upto: 1, key: "k" }, "k"), undefined);
    assert.equal(continuationDelta(conv, { upto: 3, key: "k" }, "k"), undefined);
    assert.equal(continuationDelta(conv, undefined, "k"), undefined);
    // Trimming drops whole earlier turns, but never cuts into one turn longer than the budget (an orphan tool result is a hard 400).
    const huge = "y".repeat(150_000);
    const longTurn: Message[] = [{ role: "user", content: "old" }, { role: "assistant", content: "ok" }, { role: "user", content: "now" }];
    for (let i = 0; i < 4; i++) longTurn.push({ role: "assistant", content: null, tool_calls: [{ id: `c${i}`, type: "function", function: { name: "t", arguments: "{}" } }] }, { role: "tool", tool_call_id: `c${i}`, content: huge });
    const kept = trimTranscript(longTurn);
    assert.equal(kept[0]!.role, "user");
    assert.equal(kept[0]!.content, "now");
    assert.equal(kept.length, longTurn.length - 2);
  }
  {
    const t0 = Date.parse("2026-12-13T00:00:00Z");
    const at = (s: number) => new Date(t0 + s * 1000).toISOString();
    const s = summarizeToolCalls(
      [
        { at: at(1), threadId: "a", tool: "x", ms: 1, ok: false },
        { at: at(2), threadId: "b", tool: "y", ms: 1, ok: true },
        { at: at(3), threadId: "a", tool: "x", ms: 1, ok: true },
        { at: at(4), threadId: "b", tool: "y", ms: 1, ok: true },
      ],
      t0,
    );
    assert.equal(s.tools.find((t) => t.tool === "x")?.retriesAfterError, 1);
    assert.equal(s.tools.find((t) => t.tool === "y")?.retriesAfterError, undefined);
    // An error that keeps coming back leads, with its count, even when newer one-off errors came after it.
    const failed = (i: number, error: string) => ({ at: at(10 + i), threadId: "a", tool: "z", ms: 1, ok: false, error });
    const common = summarizeToolCalls([1, 2, 3, 4].map((i) => failed(i, `Could not read https://example.com/${"p".repeat(i)}: HTTP 40${i}`)).concat(["one", "two", "three"].map((e, i) => failed(9 + i, e))), t0).tools[0]?.commonErrors;
    assert.deepEqual(common?.map((e) => [e.count, e.error]), [[4, "Could not read https://example.com/pppp: HTTP 404"], [1, "three"], [1, "two"]]);
    // A slow call names its input and its error: without them nobody could tell which address hung.
    const hung = { at: at(5), threadId: "a", tool: "web_read", ms: 900_000, ok: false, input: '{"url":"https://example.com/v"}', error: "no answer" };
    assert.deepEqual(summarizeToolCalls([hung], t0).slowest, [hung]);
    // An image counts as one image, never as the chars of its base64: a screenshot is not text in the context.
    const picture = "A".repeat(900_000);
    assert.deepEqual(resultSize(new ToolImage(picture, "image/png")), { images: 1 });
    assert.deepEqual(resultSize(new ToolParts([{ type: "text", text: "four" }, { type: "image", data: picture, mimeType: "image/png" }])), { chars: 4, images: 1 });
    assert.deepEqual([resultSize("abc"), resultSize({ a: 1 }), resultSize(undefined)], [{ chars: 3 }, { chars: 7 }, {}]);
    const sized = summarizeToolCalls([{ at: at(1), tool: "shot", ms: 1, ok: true, images: 1 }, { at: at(2), tool: "shot", ms: 1, ok: true, images: 1, chars: 4 }], t0);
    assert.deepEqual([sized.tools[0]?.images, sized.tools[0]?.totalChars], [2, 4]);
    // The [cost] line: a slow call says so with the tool's running total, a quick one of a usually slow tool is praised, the rest stay silent.
    const { feltCost, usualTimes } = await import("../../src/observers/tool-calls.ts");
    const slow = usualTimes([1, 2, 3, 4, 5].map((i) => ({ at: at(i), tool: "build", ms: 60_000, ok: true })), t0).get("build");
    assert.equal(feltCost("build", 60_000, slow), "[cost] build took 60s · last 7 days: 5 calls, 5 min in all, usually 60s");
    assert.match(feltCost("build", 5_000, slow) ?? "", /took 5s, usually 60s/);
    assert.equal(feltCost("build", 5_000, undefined), undefined);
    assert.equal(feltCost("recall", 300, { calls: 90, totalMs: 9_000, p50Ms: 100 }), undefined);
    // Repeated hand work: a 3-call run seen in two threads, and a code_run input head seen thrice; one thread alone is not a pattern.
    const { inputPreview } = await import("../../src/observers/tool-calls.ts");
    const seq = (thread: string, base: number) => ["recall", "web_read", "memory_write"].map((tool, i) => ({ at: at(base + i), threadId: thread, tool, ms: 1, ok: true }));
    const runs = [0, 1, 2].map((i) => ({ at: at(50 + i), threadId: `c${i}`, tool: "code_run", ms: 1, ok: true, input: inputPreview("code_run", { code: "const r = await tools.recall({ query: 'x' }); return r.length" }) }));
    const rep = summarizeToolCalls([...seq("a", 10), ...seq("b", 20), ...seq("solo", 30).map((r) => ({ ...r, tool: `${r.tool}_only` })), ...runs], t0).repeats;
    assert.deepEqual(rep.sequences, [{ sequence: "recall → web_read → memory_write", count: 2, threads: 2 }]);
    assert.equal(rep.codeRuns[0]?.count, 3);
    assert.equal(inputPreview("secret_request", { name: "k" }), undefined, "secret tools keep no input");
    assert.ok(inputPreview("web_read", { url: "x", token: "ghp_abcdefghijklmnop1234" })?.includes("[secret]") && !inputPreview("web_read", { token: "ghp_abcdefghijklmnop1234" })?.includes("ghp_"), "credentials are masked");
  }
  // A bare date (agents often give agenda expires as a day) is 09:00 KST, not an error.
  assert.equal(parseAt("2027-03-31"), Date.parse("2027-03-31T09:00+09:00"));
  assert.throws(() => parseAt("next week"));
  assert.equal(bandOf(49.9), 0);
  assert.equal(bandOf(75), 75);
  const budPrompts: string[] = [];
  const budBackend: AgentBackend = { async run({ prompt }) { budPrompts.push(prompt); return { sessionId: "bud-s", text: "", usage: {} }; } };
  const budLines = ["[budget] ctx 80%", undefined];
  const budCalls: (string | undefined)[] = [];
  const budOrch = new Orchestrator({ router: new ScriptedRouter(() => "새 스레드"), interfaces: () => [], builtinInterfaces: [createConsole(() => {})], threadHandler: createAgentThread(budBackend, { budgetLine: (_t, s) => { budCalls.push(s); return budLines.shift(); } }), unspecifiedFile: join(tmp, "budget", "u.jsonl"), dataDir: join(tmp, "budget"), log: (m) => logs.push(m) });
  budOrch.start();
  budOrch.submit("Console", { type: "stdin", payload: "one" });
  await budOrch.idle();
  budOrch.submit("Console", { type: "stdin", payload: "two" });
  await budOrch.idle();
  await budOrch.stop();
  assert.ok(budPrompts[0]?.endsWith("\n\n[budget] ctx 80%"));
  assert.ok(budPrompts[1] !== undefined && !budPrompts[1].includes("[budget]"));
  assert.equal(budCalls[0], undefined); // no session yet
  assert.equal(budCalls.length, 2);

  // as.Regression caught: observer.usageThreshold defaults to something other than 0.7, or an out-of-range value is accepted.
  await writeFile(settingsFile, JSON.stringify({ router: { backend: "claude", model: "haiku" }, prompts: { routing: "prompts/routing-prompt.md", agentThread: "prompts/agent-thread.md" }, observer: { usageThreshold: 1.5 } }));
  await assert.rejects(loadSettings({ configDir: cfgDir, defaultsDir }), (e: Error) => e.message.includes("observer.usageThreshold"));
  await writeFile(settingsFile, JSON.stringify({ router: { backend: "claude", model: "haiku" }, prompts: { routing: "prompts/routing-prompt.md", agentThread: "prompts/agent-thread.md" } }));
  assert.deepEqual((await loadSettings({ configDir: cfgDir, defaultsDir })).observer, { usageThreshold: 0.7 });

  // au. Regression caught: a schedule never fires when due, fires early, fires twice, or is lost across a restart.
  let schedClock = Date.parse("2026-12-01T00:00:00+09:00");
  const firedAt: Schedule[] = [];
  const schedFile = join(tmp, "sched", "schedules.jsonl");
  const makeScheduler = () => new Scheduler({ file: schedFile, now: () => schedClock, fire: (s) => firedAt.push(s), log: (m) => logs.push(m) });
  const sched1 = makeScheduler();
  const inTen = sched1.add("thr", { in: "10m", text: "ten minutes" });
  sched1.add("thr", { at: "2026-12-01T09:00", text: "nine KST" });
  const cancelled = sched1.add("thr", { in: "1h", text: "never" });
  assert.equal(sched1.cancel("other", cancelled.id), false); // another thread cannot cancel it
  assert.equal(sched1.cancel("thr", cancelled.id), true);
  assert.deepEqual(sched1.list("thr").map((s) => [s.text, s.next]), [["ten minutes", "2026-12-01T00:10:00.000+09:00"], ["nine KST", "2026-12-01T09:00:00.000+09:00"]]);
  sched1.stop();
  const sched2 = makeScheduler(); // restart
  schedClock += 9 * 60_000;
  sched2.tick();
  assert.equal(firedAt.length, 0);
  schedClock += 60_000;
  sched2.tick();
  sched2.tick();
  assert.deepEqual(firedAt.map((s) => [s.id, s.threadId, s.text]), [[inTen.id, "thr", "ten minutes"]]);
  schedClock = Date.parse("2026-12-01T09:00:00+09:00");
  sched2.tick();
  assert.deepEqual(firedAt.map((s) => s.text), ["ten minutes", "nine KST"]); // zone-less "at" means Asia/Seoul
  assert.deepEqual(sched2.list("thr"), []);
  assert.throws(() => sched2.add("thr", { in: "10m", cron: "* * * * *", text: "x" }), /exactly one/);
  assert.throws(() => sched2.add("thr", { cron: "not cron", text: "x" }), /cron/);
  sched2.stop();

  // av. Regression caught: recurrences missed while down are lost, or fire once per missed run instead of once at startup.
  firedAt.length = 0;
  schedClock = Date.parse("2026-12-01T00:00:00+09:00");
  const schedCron = new Scheduler({ file: join(tmp, "sched", "cron.jsonl"), now: () => schedClock, fire: (s) => firedAt.push(s), log: (m) => logs.push(m) });
  schedCron.add("thr", { cron: "0 9 * * *", text: "daily" });
  schedCron.stop();
  schedClock = Date.parse("2026-12-04T12:00:00+09:00"); // three 09:00 runs missed
  const schedCron2 = new Scheduler({ file: join(tmp, "sched", "cron.jsonl"), now: () => schedClock, fire: (s) => firedAt.push(s), log: (m) => logs.push(m) });
  schedCron2.start();
  schedCron2.tick();
  assert.equal(firedAt.length, 1);
  assert.equal(schedCron2.list("thr")[0]?.next, "2026-12-05T09:00:00.000+09:00");
  schedCron2.stop();
  const schedCron3 = new Scheduler({ file: join(tmp, "sched", "cron.jsonl"), now: () => schedClock, fire: (s) => firedAt.push(s), log: (m) => logs.push(m) });
  schedCron3.start();
  assert.equal(firedAt.length, 1); // the fire survived the restart: not repeated
  schedCron3.stop();

  // av1. Regression caught: a schedule waiting on another thread (after) fires by time or for some other thread, is lost on
  // restart, fires twice, or comes without what happened there.
  const afterFired: unknown[] = [];
  const makeAfter = () => new Scheduler({ file: join(tmp, "sched", "after.jsonl"), now: () => schedClock, fire: (s, cause) => afterFired.push([s.text, cause]), log: (m) => logs.push(m) });
  const schedAf = makeAfter();
  assert.throws(() => schedAf.add("thr", { after: "thr", text: "self" }), /own deploys/);
  assert.throws(() => schedAf.add("thr", { after: "w", in: "1h", text: "x" }), /exactly one/);
  schedAf.add("thr", { after: "w", text: "canvas" });
  schedAf.stop();
  schedClock += 86_400_000;
  const schedAf2 = makeAfter();
  schedAf2.start();
  schedAf2.threadDone({ thread: "other", what: "ended" });
  assert.deepEqual([afterFired.length, schedAf2.list("thr")[0]?.after, schedAf2.list("thr")[0]?.next], [0, "w", null]);
  schedAf2.threadDone({ thread: "w", what: "deploy.succeeded", sha: "abc" });
  schedAf2.threadDone({ thread: "w", what: "ended" });
  assert.deepEqual(afterFired, [["canvas", { thread: "w", what: "deploy.succeeded", sha: "abc" }]]);
  schedAf2.stop();
  const schedAf3 = makeAfter();
  assert.deepEqual(schedAf3.list("thr"), []);
  schedAf3.stop();

  // av2. Regression caught: a schedule's skill is dropped on persist, or missing from the list / the fired schedule.
  firedAt.length = 0;
  schedClock = Date.parse("2026-12-01T00:00:00+09:00");
  const schedSk = new Scheduler({ file: join(tmp, "sched", "skill.jsonl"), now: () => schedClock, fire: (s) => firedAt.push(s), log: (m) => logs.push(m) });
  schedSk.add("thr", { cron: "0 9 * * *", text: "morning", skill: "morning-digest" });
  schedSk.add("thr", { in: "1h", text: "plain" });
  schedSk.stop();
  schedClock = Date.parse("2026-12-01T10:00:00+09:00");
  const schedSk2 = new Scheduler({ file: join(tmp, "sched", "skill.jsonl"), now: () => schedClock, fire: (s) => firedAt.push(s), log: (m) => logs.push(m) });
  assert.equal(schedSk2.list("thr").find((s) => s.text === "morning")?.skill, "morning-digest");
  assert.equal(schedSk2.list("thr").find((s) => s.text === "plain")?.skill, undefined);
  schedSk2.start();
  assert.equal(firedAt.find((s) => s.text === "morning")?.skill, "morning-digest");
  schedSk2.stop();

  // av3. Regression caught: a paused schedule still falls due, the pause is lost on restart, or a resumed cron fires the runs it missed.
  firedAt.length = 0;
  schedClock = Date.parse("2026-12-01T00:00:00+09:00");
  const schedPz = new Scheduler({ file: join(tmp, "sched", "pause.jsonl"), now: () => schedClock, fire: (s) => firedAt.push(s), log: (m) => logs.push(m) });
  const pz = schedPz.add("thr", { cron: "0 9 * * *", text: "daily" });
  assert.equal(schedPz.pause("other", pz.id, true), false);
  assert.equal(schedPz.pause("thr", pz.id, true), true);
  assert.deepEqual([schedPz.list("thr")[0]?.next, schedPz.list("thr")[0]?.paused], [null, true]);
  schedPz.stop();
  schedClock = Date.parse("2026-12-03T12:00:00+09:00");
  const schedPz2 = new Scheduler({ file: join(tmp, "sched", "pause.jsonl"), now: () => schedClock, fire: (s) => firedAt.push(s), log: (m) => logs.push(m) });
  schedPz2.start();
  assert.equal(firedAt.length, 0);
  schedPz2.pause("thr", pz.id, false);
  schedPz2.tick();
  assert.equal(firedAt.length, 0);
  assert.deepEqual([schedPz2.list("thr")[0]?.next, schedPz2.list("thr")[0]?.paused], ["2026-12-04T09:00:00.000+09:00", undefined]);
  schedPz2.stop();

  // av4. Regression caught: a run's reported outcome is lost on restart, lands on another thread's schedule, or is reported before any run.
  schedClock = Date.parse("2026-12-01T00:00:00+09:00");
  const schedOc = new Scheduler({ file: join(tmp, "sched", "outcome.jsonl"), now: () => schedClock, fire: () => {}, log: (m) => logs.push(m) });
  const oc = schedOc.add("thr", { cron: "0 9 * * *", text: "daily" });
  assert.equal(schedOc.report("thr", oc.id, false, "login expired"), false);
  schedOc.run("thr", oc.id);
  assert.equal(schedOc.report("other", oc.id, false), false);
  assert.equal(schedOc.report("thr", oc.id, false, "login expired"), true);
  schedOc.stop();
  const schedOc2 = new Scheduler({ file: join(tmp, "sched", "outcome.jsonl"), now: () => schedClock, fire: () => {}, log: (m) => logs.push(m) });
  assert.deepEqual(schedOc2.history(oc.id).map((r) => [r.by, r.ok, r.note]), [["manual", false, "login expired"]]);
  assert.equal(schedOc2.list("thr")[0]?.runs?.[0]?.note, "login expired");
  // av5. Regression caught: a cron whose owner thread closed fires into a new thread (the router places it) that cannot report,
  // pause or cancel it, so every run's outcome is lost. The thread that takes the run adopts the schedule, across a restart.
  assert.equal(schedOc2.adopt("new", oc.id), false);
  assert.equal(schedOc2.adopt(oc.id, "new"), true);
  assert.equal(schedOc2.adopt(oc.id, "new"), false);
  assert.equal(schedOc2.report("thr", oc.id, true), false);
  assert.equal(schedOc2.report("new", oc.id, true, "no slack"), true);
  schedOc2.stop();
  const schedOc3 = new Scheduler({ file: join(tmp, "sched", "outcome.jsonl"), now: () => schedClock, fire: () => {}, log: (m) => logs.push(m) });
  assert.equal(schedOc3.list("new")[0]?.id, oc.id);
  assert.equal(schedOc3.list("thr").length, 0);
  assert.equal(schedOc3.history(oc.id).at(-1)?.note, "no slack");
  schedOc3.stop();

  // av5. Regression caught: a deploy approval the AI reviewer still holds is posted to the chat, where the user has nothing to
  // do with it, or one released to the user never arrives, or arrives without its options (no buttons).
  {
    const shown: string[] = [];
    const requests = new Requests(join(tmp, "av5-requests.jsonl"), (m) => logs.push(m));
    const backend: AgentBackend = { async run({ tools }) { await tools.selfDeploy?.("fix"); return { sessionId: "av5-s", text: "", usage: {} }; } };
    let id = "";
    const dir = join(tmp, "durable-av5");
    const orch = new Orchestrator({ router: new ScriptedRouter(() => "새 스레드"), interfaces: () => [], builtinInterfaces: [createConsole((s) => shown.push(s))], threadHandler: createAgentThread(backend, { requests, selfDeploy: async (_threadId, message, approve) => { id = approve(`layer ${message}`, true); return { sha: "abc", committed: true, approvalRequest: id, llmReview: true }; } }), unspecifiedFile: join(dir, "u.jsonl"), dataDir: dir, log: (m) => logs.push(m) });
    orch.start();
    orch.submit("Console", { type: "stdin", payload: "go" });
    await orch.idle();
    assert.equal(requests.get(id)?.held, true);
    assert.ok(!shown.join("").includes("layer fix"), "a held approval reached the chat");
    const released = requests.release(id);
    assert.ok(released);
    assert.equal(requests.release(id), undefined); // sent once
    assert.equal(orch.say(released.threadId, askPayload(released, "needs you")), true);
    await orch.idle();
    const text = shown.join("");
    assert.ok(text.includes("layer fix") && text.includes("needs you") && text.includes(`/answer ${id} `) && text.includes("1) deploy"), text);
    await orch.stop();
    requests.stop();
  }

  // aw. Regression caught: a request_decision answer does not come back to the requesting thread (or asks the router), or schedule.fired misses its thread.
  const awPrompts: { prompt: string; sessionId?: string }[] = [];
  const awRequests = new Requests(join(tmp, "aw-requests.jsonl"), (m) => logs.push(m));
  const awSched = new Scheduler({ file: join(tmp, "aw-sched.jsonl"), now: () => schedClock, fire: (s) => awOrch.submit("Scheduler", { type: "schedule.fired", payload: { scheduleId: s.id, threadId: s.threadId, text: s.text }, threadId: s.threadId }), log: (m) => logs.push(m) });
  const awShown: string[] = [];
  const awBackend: AgentBackend = {
    async run({ prompt, sessionId, tools }) {
      awPrompts.push({ prompt, ...(sessionId === undefined ? {} : { sessionId }) });
      if (prompt.includes("] stdin")) {
        tools.requestDecision("Deploy?", ["yes", "no"]);
        tools.schedule({ in: "5m", text: "remind me" });
      }
      return { sessionId: "aw-s", text: "", usage: {} };
    },
  };
  const awRouter = new ScriptedRouter(({ state }) => (state.type === "stdin" ? "새 스레드" : "Null"));
  const awDir = join(tmp, "durable-aw");
  const awOrch: Orchestrator = new Orchestrator({ router: awRouter, interfaces: () => [], builtinInterfaces: [createConsole((s) => awShown.push(s))], threadHandler: createAgentThread(awBackend, { scheduler: awSched, requests: awRequests }), unspecifiedFile: join(awDir, "u.jsonl"), dataDir: awDir, log: (m) => logs.push(m) });
  awOrch.start();
  const awClockStart = schedClock;
  awOrch.submit("Console", { type: "stdin", payload: "go" });
  await awOrch.idle();
  const [awThread] = awOrch.threads.list();
  assert.ok(awThread);
  const awReq = awShown.join("").match(/\/answer (\S+) /)?.[1];
  assert.ok(awReq && awShown.join("").includes("1) yes") && awShown.join("").includes("2) no"));
  assert.equal(awRequests.accept({ type: "user.decision", payload: { requestId: awReq, choice: "maybe" } }), undefined); // not an option
  const answered = awRequests.accept(awRequests.answerInput(awReq, "2") ?? { type: "none" }); // console form: option number
  assert.deepEqual(answered, { type: "user.decision", payload: { requestId: awReq, choice: "no" }, threadId: awThread.id });
  assert.equal(awRequests.accept({ type: "user.decision", payload: { requestId: awReq, choice: "no" } }), undefined); // answered once
  awOrch.submit("Console", answered as { type: string });
  await awOrch.idle();
  assert.equal(awRouter.requests.filter((r) => r.state.type === "user.decision").length, 0);
  assert.deepEqual(awPrompts.at(-1), { prompt: awPrompts.at(-1)?.prompt ?? "", sessionId: "aw-s" });
  // Regression caught: an event's payload reaches the model pretty-printed (indentation is paid as uncached input) or loses a field.
  const awPayload = (awPrompts.at(-1)?.prompt ?? "").split("\n")[1] ?? "";
  assert.match(awPrompts.at(-1)?.prompt ?? "", /^\[event [^\]]+\] user\.decision\n/);
  assert.equal(awPayload, JSON.stringify({ requestId: awReq, choice: "no" }));
  schedClock = awClockStart + 5 * 60_000;
  awSched.tick();
  await awOrch.idle();
  assert.match(awPrompts.at(-1)?.prompt ?? "", /\] schedule\.fired\n[\s\S]*remind me/);
  assert.equal(awRouter.requests.filter((r) => r.state.type === "schedule.fired").length, 0);
  assert.equal(awOrch.threads.list().length, 1);
  await awOrch.stop();
  awSched.stop();
  awRequests.stop();
  assert.equal(logs.filter((m) => m.startsWith("user.decision:")).length, 2); // the refused answers were logged
  logs.splice(0, logs.length, ...logs.filter((m) => !m.startsWith("user.decision:")));
  assert.deepEqual(parseAnswer("/answer ab12 hello world"), { id: "ab12", text: "hello world" });
  assert.equal(parseAnswer("/answer ab12"), undefined);

  // ax. Regression caught: Telegram sends a decision without inline buttons or an input with force_reply, loses the reply->request map on restart, or lets a stranger's button press answer.
  const axSent: { reply_markup?: { inline_keyboard?: { text: string; callback_data: string }[][]; force_reply?: boolean }; text: string }[] = [];
  let axUpdates: unknown[] = [];
  let axMessageId = 100;
  let axCallbackAnswers = 0;
  const axEdits: Record<string, unknown>[] = [];
  const axFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const method = String(url).split("/").pop();
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (method === "getUpdates") return new Response(JSON.stringify({ ok: true, result: axUpdates.filter((u) => (u as { update_id: number }).update_id >= body.offset) }));
    if (method === "sendMessage") { axSent.push(body); return new Response(JSON.stringify({ ok: true, result: { message_id: ++axMessageId } })); }
    if (method === "answerCallbackQuery") axCallbackAnswers++;
    if (method === "editMessageText" || method === "editMessageReplyMarkup") axEdits.push({ method, ...body });
    return new Response(JSON.stringify({ ok: true, result: {} }));
  }) as typeof fetch;
  const axState = join(tmp, "tg", "ax.json");
  const axSubmitted: { type: string; payload: unknown }[] = [];
  const axSubmit = (_source: string, input: { type: string; payload?: unknown }) => { axSubmitted.push({ type: input.type, payload: input.payload }); };
  const axTg = () => createTelegramDm({ token: "TOKEN", allowedUserIds: [7], stateFile: axState, fetch: axFetch, log: (m) => logs.push(m) });
  const axA = axTg();
  const ev = (payload: unknown) => ({ id: "ax", type: "message", source: "AgentThread", payload, createdAt: "" });
  await axA.iface.deliver(ev({ text: "Deploy?", request: { id: "r1", kind: "decision", options: ["yes", "no"] } }), { attempt: 1, address: 9 });
  await axA.iface.deliver(ev({ text: "Name?", request: { id: "r2", kind: "input" } }), { attempt: 1, address: 9 });
  assert.deepEqual(axSent[0]?.reply_markup?.inline_keyboard, [[{ text: "yes", callback_data: "d:r1:0" }], [{ text: "no", callback_data: "d:r1:1" }]]);
  // An input carries no force_reply: clients keep an unanswered one as a sticky reply bar shown on every visit.
  assert.equal(axSent[1]?.reply_markup?.force_reply, undefined);
  const axB = axTg(); // restart: the maps come from the state file
  axUpdates = [
    { update_id: 1, callback_query: { id: "cb0", from: { id: 99 }, data: "d:r1:0" } },
    { update_id: 2, callback_query: { id: "cb1", from: { id: 7 }, data: "d:r1:1" } },
    { update_id: 3, message: { chat: { id: 9 }, from: { id: 7 }, text: "unrelated" } },
    { update_id: 4, message: { chat: { id: 9 }, from: { id: 7 }, text: "Ranolp", reply_to_message: { message_id: 102 } } },
  ];
  await axB.pollOnce(axSubmit);
  assert.deepEqual(axSubmitted, [
    { type: "user.decision", payload: { requestId: "r1", choice: "no" } },
    { type: "telegram.message", payload: { chatId: 9, userId: 7, text: "unrelated" } },
    { type: "user.input", payload: { requestId: "r2", text: "Ranolp" } },
  ]);
  assert.equal(axCallbackAnswers, 2); // every button press stops the spinner, allowed or not
  // A pressed decision loses its buttons (the text shows the choice); a second press answers nothing and only strips the buttons.
  await axA.iface.deliver(ev({ text: "Ship?", request: { id: "r3", kind: "decision", options: ["deploy", "discard"] } }), { attempt: 1, address: 9 });
  const axC = axTg();
  const axPress = (update_id: number) => ({ update_id, callback_query: { id: `cb${update_id}`, from: { id: 7 }, data: "d:r3:0", message: { message_id: 500, chat: { id: 9 }, text: "Ship?" } } });
  axUpdates = [axPress(5), axPress(6)];
  axSubmitted.length = 0;
  await axC.pollOnce(axSubmit);
  assert.deepEqual(axSubmitted, [{ type: "user.decision", payload: { requestId: "r3", choice: "deploy" } }]);
  assert.deepEqual(axEdits, [
    { method: "editMessageText", chat_id: 9, message_id: 500, text: "Ship?\n\n✅ deploy" },
    { method: "editMessageReplyMarkup", chat_id: 9, message_id: 500, reply_markup: { inline_keyboard: [] } },
  ]);
  // An initiative's message carries 👍/👎/🔕 (after a link button); a press records the outcome, keeps the link and submits nothing; an unknown id is told so.
  axSent.length = 0;
  await axA.iface.deliver(ev({ text: "PR 리뷰 밀렸어\nhttps://x.y", body: "PR 리뷰 밀렸어", button: { text: "열기", url: "https://x.y" }, initiative: "i1" }), { attempt: 1, address: 9 });
  const fbRows = axSent[0]?.reply_markup?.inline_keyboard;
  assert.deepEqual(fbRows?.[1]?.map((b) => b.callback_data), ["f:i1:accepted", "f:i1:rejected", "f:i1:stop"]);
  const fbGot: [string, string][] = [];
  const fbTg = createTelegramDm({ token: "TOKEN", allowedUserIds: [7], stateFile: axState, fetch: axFetch, log: (m) => logs.push(m), onFeedback: (id, outcome) => { if (id !== "i1") throw new Error(`no initiative ${id}`); fbGot.push([id, outcome]); } });
  const fbMarkup = { inline_keyboard: fbRows };
  axUpdates = [
    { update_id: 20, callback_query: { id: "cb20", from: { id: 7 }, data: "f:i1:stop", message: { message_id: 510, chat: { id: 9 }, text: "PR 리뷰 밀렸어", reply_markup: fbMarkup } } },
    { update_id: 21, callback_query: { id: "cb21", from: { id: 7 }, data: "f:zz:accepted", message: { message_id: 511, chat: { id: 9 }, text: "x" } } },
  ];
  axSubmitted.length = 0;
  axEdits.length = 0;
  await fbTg.pollOnce(axSubmit);
  assert.deepEqual(fbGot, [["i1", "stop"]]);
  assert.deepEqual(axSubmitted, []);
  assert.deepEqual(axEdits[0], { method: "editMessageText", chat_id: 9, message_id: 510, text: "PR 리뷰 밀렸어\n\n🔕 그만", reply_markup: { inline_keyboard: [fbRows?.[0]] } });
  assert.equal(axEdits[1]?.["method"], "editMessageReplyMarkup");
  logs.splice(0, logs.length, ...logs.filter((m) => !m.includes("feedback zz")));
  // A sticker reaches the agent (emoji, set, ids; an animated one is viewed by its thumbnail); a set lists every sticker; a still file comes back as an image.
  axUpdates = [{ update_id: 7, message: { message_id: 600, chat: { id: 9 }, from: { id: 7 }, sticker: { file_id: "F1", emoji: "😀", set_name: "Pack", is_animated: true, thumbnail: { file_id: "T1" } } } }];
  axSubmitted.length = 0;
  await axC.pollOnce(axSubmit);
  assert.deepEqual(axSubmitted, [{ type: "telegram.message", payload: { chatId: 9, userId: 7, text: "", sticker: { fileId: "F1", kind: "animated", emoji: "😀", setName: "Pack", viewFileId: "T1" }, messageId: 600 } }]);
  const stFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (u.endsWith("/getStickerSet")) return new Response(JSON.stringify({ ok: true, result: { name: body.name, title: "My Pack", stickers: [{ file_id: "S0", emoji: "🙂", set_name: body.name }, { file_id: "S1", emoji: "😢", is_video: true, thumbnail: { file_id: "T2" } }] } }));
    if (u.endsWith("/getFile")) return new Response(JSON.stringify({ ok: true, result: { file_path: body.file_id === "S0" ? "stickers/a.webp" : "stickers/b.webm" } }));
    if (u.includes("/file/botTOKEN/stickers/")) return new Response(new Uint8Array([1, 2, 3]));
    return new Response("nope", { status: 404 });
  }) as typeof fetch;
  const st = telegramStickers({ token: "TOKEN", fetch: stFetch });
  assert.deepEqual(await st.set("Pack"), { name: "Pack", title: "My Pack", stickers: [{ index: 0, fileId: "S0", kind: "static", emoji: "🙂", viewFileId: "S0" }, { index: 1, fileId: "S1", kind: "video", emoji: "😢", viewFileId: "T2" }] });
  assert.deepEqual(await st.file("S0"), { kind: "image", data: Buffer.from([1, 2, 3]).toString("base64"), mimeType: "image/webp" });
  // Regression caught: a video sticker (.webm) read as a file went to speech-to-text instead of naming its thumbnail.
  await assert.rejects(st.file("S1"), /viewFileId/);
  // A photo (largest size) or document reaches the agent with its caption as text; a reply names the message it answers.
  axUpdates = [
    { update_id: 8, message: { message_id: 601, chat: { id: 9 }, from: { id: 7 }, caption: "look", photo: [{ file_id: "P0", file_size: 10 }, { file_id: "P1", file_size: 99 }] } },
    { update_id: 9, message: { message_id: 602, chat: { id: 9 }, from: { id: 7 }, document: { file_id: "D1", file_name: "a.log", mime_type: "text/plain" } } },
    { update_id: 10, message: { message_id: 603, chat: { id: 9 }, from: { id: 7 }, text: "this", reply_to_message: { message_id: 42, text: "earlier", from: { id: 1, is_bot: true } } } },
  ];
  axSubmitted.length = 0;
  await axC.pollOnce(axSubmit);
  assert.deepEqual(axSubmitted, [
    { type: "telegram.message", payload: { chatId: 9, userId: 7, text: "look", file: { kind: "photo", fileId: "P1", size: 99 }, messageId: 601 } },
    { type: "telegram.message", payload: { chatId: 9, userId: 7, text: "", file: { kind: "document", fileId: "D1", fileName: "a.log", mimeType: "text/plain" }, messageId: 602 } },
    { type: "telegram.message", payload: { chatId: 9, userId: 7, text: "this", replyTo: { messageId: 42, text: "earlier", fromBot: true }, messageId: 603 } },
  ]);
  // An outgoing reply carries reply_parameters; a file goes out as multipart sendDocument / sendPhoto.
  axSent.length = 0;
  await axA.iface.deliver(ev({ text: "re", replyTo: 603 }), { attempt: 1, address: 9 });
  assert.deepEqual((axSent[0] as { reply_parameters?: unknown } | undefined)?.reply_parameters, { message_id: 603, allow_sending_without_reply: true });
  const upForms: { url: string; form: FormData }[] = [];
  const upTg = createTelegramDm({ token: "TOKEN", allowedUserIds: [7], stateFile: axState, log: (m) => logs.push(m), fetch: (async (url: string | URL | Request, init?: RequestInit) => {
    if (init?.body instanceof FormData) upForms.push({ url: String(url), form: init.body });
    return new Response(JSON.stringify({ ok: true, result: {} }));
  }) as typeof fetch });
  await upTg.iface.deliver({ id: "f1", type: "file", source: "AgentThread", payload: { content: "hello", fileName: "h.txt", caption: "cap", replyTo: 5 }, createdAt: "" }, { attempt: 1, address: 9 });
  const upPath = join(tmp, "tg", "pic.png");
  await writeFile(upPath, new Uint8Array([1, 2]));
  await upTg.iface.deliver({ id: "f2", type: "file", source: "AgentThread", payload: { path: upPath, asPhoto: true }, createdAt: "" }, { attempt: 1, address: 9 });
  assert.ok(upForms[0]?.url.endsWith("/sendDocument") && upForms[1]?.url.endsWith("/sendPhoto"));
  assert.equal(upForms[0]?.form.get("caption"), "cap");
  assert.equal(upForms[0]?.form.get("reply_parameters"), JSON.stringify({ message_id: 5, allow_sending_without_reply: true }));
  assert.equal(await (upForms[0]?.form.get("document") as File).text(), "hello");
  assert.equal((upForms[1]?.form.get("photo") as File).name, "pic.png");
  // Deliveries go one at a time. Regression caught: a file upload with no time limit stalls every later event, and one dropped connection loses the file.
  let dropped = 0;
  const dropTg = createTelegramDm({ token: "TOKEN", allowedUserIds: [7], stateFile: axState, log: (m) => logs.push(m), fetch: (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).endsWith("/sendDocument")) {
      assert.ok(init?.signal instanceof AbortSignal, "an upload has a time limit");
      if (dropped++ === 0) throw new TypeError("fetch failed");
    }
    return new Response(JSON.stringify({ ok: true, result: { message_id: 77 } }));
  }) as typeof fetch });
  assert.deepEqual((await dropTg.iface.deliver({ id: "f3", type: "file", source: "AgentThread", payload: { content: "x", fileName: "x.txt" }, createdAt: "" }, { attempt: 1, address: 9 }) as { messageIds?: number[] } | undefined)?.messageIds, [77]);
  assert.equal(dropped, 2);
  // Discord's sends keep the same promise.
  {
    const realFetch = globalThis.fetch;
    let tries = 0;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      assert.ok(init?.signal instanceof AbortSignal, "a Discord call has a time limit");
      if (tries++ === 0) throw new TypeError("fetch failed");
      return new Response(JSON.stringify({ id: "1" }));
    }) as typeof fetch;
    try {
      await createDiscordDm({ token: "T", log: (m) => logs.push(m) }).iface.deliver(ev({ text: "hi" }), { attempt: 1, address: "123" });
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.equal(tries, 2);
  }
  // telegram_file_read: an image comes back as one, text as text, binary is refused.
  const frFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (u.endsWith("/getFile")) return new Response(JSON.stringify({ ok: true, result: { file_path: { I: "photos/x.jpg", T: "documents/a.log", B: "documents/b.bin" }[body.file_id as string] } }));
    if (u.endsWith("/photos/x.jpg")) return new Response(new Uint8Array([9]));
    if (u.endsWith("/documents/a.log")) return new Response("line 1\n");
    if (u.endsWith("/documents/b.bin")) return new Response(new Uint8Array([0xff, 0xfe, 0x00]));
    return new Response("nope", { status: 404 });
  }) as typeof fetch;
  const fr = telegramStickers({ token: "TOKEN", fetch: frFetch });
  assert.deepEqual(await fr.file("I"), { kind: "image", data: Buffer.from([9]).toString("base64"), mimeType: "image/jpeg" });
  assert.deepEqual(await fr.file("T"), { kind: "text", text: "line 1\n" });
  await assert.rejects(fr.file("B"), /cannot be read/);
  const stImage = await toolResult(() => new ToolImage("AQID", "image/webp"));
  assert.deepEqual(stImage, { content: [{ type: "image", data: "AQID", mimeType: "image/webp" }] });

  // image_edit shows its result. Regression caught: only a temp path comes back (agents cannot Read there, so a cut that misses the face is sent unseen), a small result is enlarged, or the crop lands elsewhere than x, y.
  if (process.platform === "darwin") {
    // 1600x800 blue with four single red pixels: a crop that starts on one must start red (sips cuts the centre for offset 0 0).
    const [w, h] = [1600, 800];
    const raw = Buffer.alloc(h * (1 + w * 3));
    const red = (x: number, y: number) => (x === 0 || x === 1000) && (y === 0 || y === 500);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw[y * (1 + w * 3) + 1 + x * 3 + (red(x, y) ? 0 : 2)] = 255;
    const chunk = (type: string, data: Buffer) => {
      const body = Buffer.concat([Buffer.from(type), data]);
      const [len, crc] = [Buffer.alloc(4), Buffer.alloc(4)];
      len.writeUInt32BE(data.length);
      crc.writeUInt32BE(crc32(body));
      return Buffer.concat([len, body, crc]);
    };
    const ihdr = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 8, 2, 0, 0, 0]);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    const source = join(tmp, "image-edit.png");
    await writeFile(source, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]));
    const edit = toolCatalog({ tools: {} as AgentTools, deps: {} }).find((t) => t.name === "image_edit")!;
    const look = async (args: object) => {
      const { content, isError } = await toolResult(() => edit.run({ source, ...args }));
      assert.equal(isError, undefined, JSON.stringify(content));
      const [text, image] = content;
      assert.ok(text?.type === "text" && image?.type === "image" && image.mimeType === "image/png");
      const png = Buffer.from(image.data, "base64");
      const idat: Buffer[] = [];
      for (let at = 8; at < png.length; at += 12 + png.readUInt32BE(at)) if (png.toString("latin1", at + 4, at + 8) === "IDAT") idat.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
      const pixel = inflateSync(Buffer.concat(idat)); // the first pixel is stored as it is under every PNG filter
      return { result: (JSON.parse(text.text) as { result: unknown }).result, shown: [png.readUInt32BE(16), png.readUInt32BE(20)], red: pixel[1]! > pixel[3]! };
    };
    const { red: _, ...whole } = await look({});
    assert.deepEqual(whole, { result: { width: 1600, height: 800 }, shown: [768, 384] });
    for (const [x, y] of [[1000, 500], [1000, 0], [0, 500], [0, 0]]) assert.deepEqual(await look({ crop: { x, y, width: 16, height: 16 } }), { result: { width: 16, height: 16 }, shown: [16, 16], red: true }, `crop at ${x},${y}`);
  }

  passed = true;
} finally {
  await finish(passed);
}
