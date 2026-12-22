// Checks: panel-http. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Orchestrator } from "../../src/orchestrator/orchestrator.ts";
import type { Event } from "../../src/orchestrator/event.ts";
import type { ThreadHandler } from "../../src/threads/thread-handler.ts";
import { ScriptedRouter } from "../../src/router/scripted.ts";
import { type Message } from "../../src/threads/gemini-app-backend.ts";
import { Scheduler } from "../../src/scheduler/scheduler.ts";
import { cadence, frequency, occurrences, renderLog, renderMonth, renderSchedules, renderWeek, scheduleHeadline, startPanel, threadForest } from "../../src/panel/panel.ts";
import { validateA2ui } from "../../src/threads/a2ui.ts";
import { createMessageLintGate, lintMessage } from "../../src/threads/message-lint.ts";
import { answersNag, refusalLine, stopDecision, stopSpent } from "../../src/threads/agent-thread.ts";
import { ANNOTATE_DEFAULTS, annotatable, createAnnotator, parseAnnotate, renderAnnotation } from "../../src/annotator/annotator.ts";
import { ThreadRegistry } from "../../src/orchestrator/threads.ts";
import { Supervisor } from "../../src/supervisor/supervisor.ts";
import { Watch } from "../../src/sources/watch.ts";
import { tmp, unspecifiedFile, logs, handler, until, router, finish } from "./fixture.ts";

let passed = false;
try {
  // bs. Regression caught: a panel request without the cookie is served (or a GET mutates), an inbox send reaches the wrong thread, leaves the event in the inbox, or is lost on restart; a drop leaves the event in the inbox or goes unjournaled; the status JSON omits a schedule.
  {
    const dir = join(tmp, "panel");
    const hang = { on: true };
    const seenP: Event[] = [];
    const handlerP: ThreadHandler = { name: "threads", async receive(event) { seenP.push(event); if (hang.on) await new Promise(() => {}); } };
    const mkP = () => new Orchestrator({ router: new ScriptedRouter(() => "Unspecified"), interfaces: () => [], threadHandler: handlerP, unspecifiedFile: join(dir, "u.jsonl"), dataDir: dir, log: (m) => logs.push(m) });
    const schedP = new Scheduler({ file: join(dir, "schedules.jsonl"), now: () => Date.parse("2026-12-01T00:00:00+09:00"), fire: () => {}, log: (m) => logs.push(m) });
    const uiCalls: { threadId: string; action: unknown }[] = [];
    const depsOf = (o: Orchestrator) => ({
      inbox: () => o.inbox(),
      sendParked: (id: string, to: { threadId: string } | { newThread: true }) => o.sendParked(id, to),
      dropParked: (id: string) => o.dropParked(id),
      threads: () => o.threads.list().map((t) => ({ id: t.id, origin: t.origin })),
      schedules: () => schedP.listAll(),
      requests: () => [],
      answer: () => false,
      close: () => false,
      journal: (n: number) => o.journalTail(n),
      mcp: () => [{ name: "demo", state: "failed" as const, lastError: "boom" }],
      mcpLogin: { state: () => ({ state: "idle" as const }), start: () => undefined },
      sources: () => [],
      jira: async () => ({ state: "not-logged-in" as const }),
      jiraLogin: { state: () => ({ state: "idle" as const }), start: () => {}, choose: () => {} },
      conversation: (id: string) => o.threadLog(id),
      uiAction: (threadId: string, action: unknown) => {
        uiCalls.push({ threadId, action });
        return o.threads.has(threadId); // not submitted: the hanging handler would replay it on restart
      },
      endedThreads: () => o.endedThreads(20),
      closeThread: (id: string) => o.closeThread(id),
      toolCalls: async () => new Map([[parked[0]?.id ?? "", [{ name: "jira_read", input: { key: "P-1" } }]]]),
      composing: () => false,
      busy: () => new Set<string>(),
      chatSend: (to: { threadId: string } | { newThread: true }, text: string) => {
        const id = "threadId" in to && o.threads.has(to.threadId) ? to.threadId : o.threads.open({ interface: "WebChat" }).id;
        o.submit("WebChat", { type: "webchat.message", threadId: id, payload: { text } });
        return id;
      },
    });
    const post = (panel: { port: number }, path: string, body: unknown, cookie = true) =>
      fetch(`http://127.0.0.1:${panel.port}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: "rhobot_panel=tok" } : {}) }, body: JSON.stringify(body) });
    const get = (panel: { port: number }, path: string, cookie = true) => fetch(`http://127.0.0.1:${panel.port}${path}`, { redirect: "manual", headers: cookie ? { Cookie: "rhobot_panel=tok" } : {} });

    const p1 = mkP();
    p1.start();
    const target = p1.threads.open({ interface: "Console" });
    const parked = ["a", "b", "c", "d"].map((x) => p1.submit("check", { type: "mystery", payload: x }));
    await p1.idle();
    assert.equal(p1.inbox().length, 4);
    const panel1 = await startPanel({ port: 0, token: "tok", deps: depsOf(p1), log: (m) => logs.push(m) });
    assert.equal((await get(panel1, "/", false)).status, 401);
    assert.equal((await get(panel1, "/api/state", false)).status, 401);
    assert.equal((await post(panel1, "/api/inbox/drop", { id: parked[3]?.id }, false)).status, 401);
    assert.equal((await get(panel1, "/api/inbox/drop")).status, 404); // no GET mutation
    assert.equal(p1.inbox().length, 4);
    assert.equal((await get(panel1, "/?token=wrong", false)).status, 401);
    const login = await get(panel1, "/?token=tok", false);
    assert.equal(login.status, 302);
    assert.match(login.headers.get("set-cookie") ?? "", /rhobot_panel=tok; HttpOnly; SameSite=Strict/);
    assert.equal((await get(panel1, "/")).status, 200);
    // A one-time login code signs a browser in once; reused or made up, it is refused.
    {
      const code = panel1.loginCode();
      const first = await get(panel1, `/?login=${code}`, false);
      assert.equal(first.status, 200);
      assert.match(first.headers.get("set-cookie") ?? "", /rhobot_panel=tok;.*SameSite=Strict/);
      assert.equal((await get(panel1, `/?login=${code}`, false)).status, 401);
      assert.equal((await get(panel1, "/?login=made-up", false)).status, 401);
    }
    {
      // The Status and Journal pages do not wait on the connections (keychain reads, a Jira lookup) only Settings shows.
      const slow = await startPanel({ port: 0, token: "tok", deps: { ...depsOf(p1), jira: () => new Promise<never>(() => {}) }, log: () => {} });
      for (const page of ["status", "journal"]) {
        const res = await Promise.race([get(slow, `/api/page/${page}`), new Promise<undefined>((r) => setTimeout(r, 1_000))]);
        assert.equal(res?.status, 200, `/api/page/${page} waited on the Jira status`);
      }
      await slow.close();
    }
    // send to the chosen thread; the handler hangs, which stands for a crash during the turn
    const sent = await post(panel1, "/api/inbox/send", { id: parked[0]?.id, threadId: target.id });
    assert.equal(sent.status, 200);
    await until(() => seenP.length === 1, "the sent event to reach the thread");
    assert.equal(seenP[0]?.id, parked[0]?.id);
    assert.equal(seenP[0]?.threadId, target.id);
    assert.deepEqual(p1.inbox().map((p) => p.event.id), parked.slice(1).map((e) => e.id));
    // Stop hook: text-only endings are pushed back to the tools; silence, a reached user and the retry end normally
    assert.equal(stopDecision({ lastText: "hi", reached: false, active: false })?.decision, "block");
    assert.equal(stopDecision({ lastText: "hi", reached: true, active: false }), undefined);
    assert.equal(stopDecision({ lastText: "", reached: false, active: false }), undefined);
    assert.equal(stopDecision({ lastText: undefined, reached: false, active: false }), undefined);
    assert.equal(stopDecision({ lastText: "hi", reached: false, active: true }), undefined);
    // Already sent back this turn: the SDK's "no visible output" nag restarts with active false, and must not ping-pong
    assert.equal(stopDecision({ lastText: "hi", reached: false, active: false, blocked: true }), undefined);
    // A quiet end (empty text) draws the SDK nag; the line answering it is not blocked again
    {
      let spent = stopSpent(false, "", false);
      assert.equal(spent, true);
      assert.equal(stopDecision({ lastText: "기다리는 중이야.", reached: false, active: false, blocked: spent }), undefined);
      assert.equal(stopSpent(false, "hi", false), false);
      spent = stopSpent(false, "hi", true);
      assert.equal(spent, true);
    }
    // The SDK nags an empty end without running Stop, so the nag is read from the transcript: the line answering it is not blocked
    {
      const tool = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "x" }] } });
      const result = JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "ok" }] } });
      const nag = JSON.stringify({ type: "user", message: { content: "[Your previous response had no visible output. Please continue and produce a user-visible response.]" } });
      const answer = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "기다리는 중이야." }] } });
      assert.equal(answersNag([tool, result, nag, answer].join("\n")), true);
      assert.equal(answersNag([tool, result, answer].join("\n")), false);
      assert.equal(answersNag([nag, tool, result, answer].join("\n")), false);
      assert.equal(answersNag(""), false);
      // The CLI writes bookkeeping entries (Stop hook progress, system notes) after the answer; they must not hide the nag
      const progress = JSON.stringify({ type: "progress", data: { type: "hook_progress", hookEvent: "Stop" } });
      const system = JSON.stringify({ type: "system", subtype: "stop_hook_summary" });
      assert.equal(answersNag([tool, result, nag, answer, progress, system].join("\n")), true);
      assert.equal(answersNag([tool, result, answer, progress].join("\n")), false);
    }
    // A refused request leaves a log line, whether another model answered in its place or the turn ended
    assert.match(refusalLine("t1", { type: "system", subtype: "model_refusal_fallback", original_model: "a", fallback_model: "b", api_refusal_category: "bio" }) ?? "", /thread t1\): a → b, category bio/);
    assert.match(refusalLine("t1", { type: "system", subtype: "model_refusal_no_fallback", original_model: "a", api_refusal_category: null }) ?? "", /a, no fallback, category unknown/);
    assert.equal(refusalLine("t1", { type: "system", subtype: "init" }), undefined);
    assert.equal(refusalLine("t1", { type: "result", subtype: "success" }), undefined);
    // Annotator: only chat messages long enough; settings validation; shadow logs in the background, inject waits and renders
    assert.equal(annotatable({ type: "telegram.message", payload: { text: "좋은듯" } }, 8), undefined);
    assert.equal(annotatable({ type: "telegram.message", payload: { text: "  아까 그 카드 어떻게 됐어?  " } }, 8), "아까 그 카드 어떻게 됐어?");
    assert.equal(annotatable({ type: "jira.issue.updated", payload: { text: "아까 그 카드 어떻게 됐어?" } }, 8), undefined);
    assert.deepEqual(parseAnnotate("s.json", undefined), ANNOTATE_DEFAULTS);
    assert.equal(parseAnnotate("s.json", { mode: "inject", timeoutMs: 5000 }).mode, "inject");
    assert.throws(() => parseAnnotate("s.json", { mode: "loud" }), /annotate.mode/);
    {
      const dir = await mkdtemp(join(tmpdir(), "rhobot-annotate-"));
      const sample = { intent: "카드 상태 확인", references: [{ what: "ACME-1", source: "jira:ACME-1", detail: "리뷰 중" }], ambiguities: ["어느 카드인지"], assumptions: [], confidence: 0.7 };
      let mode: "shadow" | "inject" | "off" = "shadow";
      let runs = 0;
      const annotator = createAnnotator({ config: () => ({ ...ANNOTATE_DEFAULTS, mode }), run: async () => { runs++; return sample; }, recent: () => [], logFile: join(dir, "a.jsonl"), log: () => {} });
      const ev = { id: "e1", type: "telegram.message", source: "TelegramDM", payload: { text: "아까 그 카드 어떻게 됐어?" }, createdAt: new Date().toISOString() } as Event;
      assert.equal(await annotator.forPrompt("t1", ev), undefined);
      await until(() => runs === 1, "the shadow annotation to run");
      mode = "inject";
      const block = await annotator.forPrompt("t1", ev);
      assert.match(block ?? "", /의도: 카드 상태 확인 \(확신 70%\)/);
      assert.match(block ?? "", /ACME-1 — 리뷰 중 \(jira:ACME-1\)/);
      assert.equal(renderAnnotation(sample), block);
      mode = "off";
      assert.equal(await annotator.forPrompt("t1", ev), undefined);
      assert.equal(runs, 2);
      await rm(dir, { recursive: true, force: true });
    }
    // Feedback classifier: invalid answers dropped; worded replies become outcomes once (stop needs more confidence); annotations graded once
    {
      const { FeedbackClassifier, parseBatchAnswers, jevBatch } = await import("../../src/feedback/classify.ts");
      const qs: { id: string; instructions: string; criteria: Record<string, string> }[] = [{ id: "q1", instructions: "", criteria: { a: "", b: "" } }, { id: "q2", instructions: "", criteria: { a: "" } }];
      assert.deepEqual(parseBatchAnswers({ q1: { type: "choice", choice: "b", confidence: 0.9 }, q2: "zzz" }, qs), { q1: { choice: "b", confidence: 0.9 } });
      let sent: Record<string, unknown> = {};
      const jev = jevBatch({ baseUrl: "https://x/", apiKey: "k", model: "m", fetch: (async (_url: string, init: { body: string }) => { sent = JSON.parse(init.body); return new Response(JSON.stringify({ answers: { q1: { type: "choice", choice: "a" } } })); }) as unknown as typeof fetch });
      assert.deepEqual(await jev({ s: 1 }, qs), { q1: { choice: "a" } });
      assert.deepEqual(Object.keys(sent["questions"] as object), ["q1", "q2"]);
      const dir = await mkdtemp(join(tmpdir(), "rhobot-fbc-"));
      const old = new Date(Date.now() - 3_600_000).toISOString();
      await writeFile(join(dir, "ann.jsonl"), `${JSON.stringify({ at: old, threadId: "t1", eventId: "m1", text: "그거 해줘", annotation: { intent: "x", references: [], ambiguities: [], assumptions: ["y"], confidence: 0.5 } })}\n`);
      const initiatives = [
        { id: "i1", threadId: "t1", category: "c", mode: "suggest" as const, what: "w", why: "y", at: Date.now() - 3_600_000 },
        { id: "i2", threadId: "t1", category: "c", mode: "suggest" as const, what: "w", why: "y", at: Date.now() - 3_600_000 },
      ];
      const entries = [
        { at: old, threadId: "t1", direction: "in" as const, type: "telegram.message", eventId: "m1", text: "그거 해줘" },
        { at: new Date().toISOString(), threadId: "t1", direction: "out" as const, type: "message", eventId: "m1.0", text: "했어" },
      ];
      const recorded: string[] = [];
      let calls = 0;
      const fbc = () => new FeedbackClassifier({
        classify: async (_state, questions) => {
          calls++;
          const out: Record<string, { choice: string; confidence?: number }> = {};
          for (const q of questions) out[q.id] = q.id === "i_i1" ? { choice: "accepted", confidence: 0.9 } : q.id === "i_i2" ? { choice: "stop", confidence: 0.8 } : { choice: Object.keys(q.criteria)[0] as string };
          return out;
        },
        unanswered: () => initiatives,
        record: (id, outcome) => recorded.push(`${id}:${outcome}`),
        transcript: { search: (q) => (q.around !== undefined ? entries : [...entries].reverse()) },
        annotationsFile: join(dir, "ann.jsonl"),
        logFile: join(dir, "log.jsonl"),
      });
      assert.deepEqual(await fbc().run(), { initiatives: 2, annotations: 1 });
      assert.deepEqual(recorded, ["i1:accepted"]);
      assert.deepEqual(await fbc().run(), { initiatives: 0, annotations: 0 });
      assert.equal(calls, 2);
      const { summarizeClassified } = await import("../../src/feedback/classify.ts");
      const s = summarizeClassified(join(dir, "log.jsonl"), 0);
      assert.deepEqual([s.initiatives.total, s.initiatives.applied, s.annotations.total], [2, 1, 1]);
      await rm(dir, { recursive: true, force: true });
    }
    // Deploy gate: tree alone first, then typecheck/check/probe side by side; a failure names the first failing stage in gate order
    {
      const { gate } = await import("../../src/supervisor/releases.ts");
      let live = 0;
      let peak = 0;
      const order: string[] = [];
      const fake = (fail?: string) => async (command: string, args: string[]) => {
        const stage = args.includes("--probe") ? "probe" : args[0] === "scripts/check.ts" ? "check" : command.endsWith("tsc") ? "typecheck" : "tree";
        order.push(stage);
        live++;
        peak = Math.max(peak, live);
        await new Promise((r) => setTimeout(r, 5));
        live--;
        return { code: stage === fail ? 2 : 0, output: "" };
      };
      assert.deepEqual(await gate(fake(), "node", "/x"), { ok: true });
      assert.equal(order[0], "tree");
      assert.equal(peak, 3, "typecheck, check and probe overlap");
      const bad = await gate(fake("probe"), "node", "/x");
      assert.equal(bad.ok === false && bad.stage, "probe");
    }
    // Juice: content blocks of one call fold by id; a halved thinking budget at the same effort is flagged as a shift
    {
      const { CallSampler, juice } = await import("../../src/observers/usage-ledger.ts");
      const s = new CallSampler();
      s.add({ id: "m1", model: "claude-x", usage: { output_tokens: 40 }, content: [{ type: "thinking", thinking: "abcd" }] });
      s.add({ id: "m1", model: "claude-x", usage: { output_tokens: 40 }, content: [{ type: "text", text: "hello" }] });
      assert.deepEqual(s.samples(), [{ model: "claude-x", out: 40, think: 4, vis: 5 }]);
      const now = Date.parse("2026-06-20T00:00:00Z");
      const row = (daysAgo: number, out: number) => ({ at: new Date(now - daysAgo * 86_400_000).toISOString(), kind: "agent" as const, costUsd: 0, durationMs: 0, numTurns: 1, models: {}, effort: "medium", calls: [...Array(25)].map(() => ({ model: "claude-x", out, think: 10, vis: 100 })) });
      const j = juice([row(10, 530), row(1, 330)], now)["claude-x medium"];
      assert.deepEqual(j?.thinkTokensPerCall, { recent: 300, baseline: 500 });
      assert.equal(j?.shifted, true);
      assert.equal(juice([row(10, 530), row(1, 520)], now)["claude-x medium"]?.shifted, undefined);
      // Hidden thinking (no thinking text on any call): the per-character calibration absorbs it, the estimate is 0 in both windows, yet output halved
      const hidden = (daysAgo: number, out: number, vis: number) => ({ ...row(daysAgo, 0), calls: [...Array(25)].map(() => ({ model: "claude-x", out, think: 0, vis })) });
      const h = juice([hidden(10, 300, 100), hidden(1, 150, 50)], now)["claude-x medium"];
      assert.deepEqual(h?.thinkTokensPerCall, { recent: 0, baseline: 0 });
      assert.equal(h?.shifted, true, "a halved output per call at the same effort is a shift even when thinking is hidden");
      // Streamed block usage is a tiny early count (8 tokens either way); the run's total output per call is what halved
      const streamed = (daysAgo: number, total: number) => ({ ...hidden(daysAgo, 8, 50), models: { "claude-x": { input: 0, output: total, cacheRead: 0, cacheCreation: 0, costUsd: 0 } } });
      const st = juice([streamed(10, 25 * 400), streamed(1, 25 * 200)], now)["claude-x medium"];
      assert.deepEqual(st?.outTokensPerCall, { recent: 200, baseline: 400 }, "output per call comes from the run total, not the streamed block usage");
      assert.equal(st?.shifted, true);
      // Speed: stream events time a call from the request (run start or tool results) to the first delta, and its output over the streaming time
      {
        const { speed } = await import("../../src/observers/usage-ledger.ts");
        const t = new CallSampler(1000);
        t.sent(2000);
        t.stream({ type: "message_start", message: { id: "m2", model: "claude-x" } }, 2100);
        t.stream({ type: "content_block_delta" }, 2800);
        t.stream({ type: "content_block_delta" }, 3000);
        t.stream({ type: "message_delta", usage: { output_tokens: 100 } }, 4700);
        t.stream({ type: "message_stop" }, 4800);
        t.add({ id: "m2", model: "claude-x", usage: { output_tokens: 3 }, content: [{ type: "text", text: "hi" }] });
        assert.deepEqual(t.samples(), [{ model: "claude-x", out: 100, think: 0, vis: 2, ttftMs: 800, tps: 50 }]);
        const sp = speed([{ ...row(1, 0), calls: t.samples() }], now)["claude-x"];
        assert.deepEqual(sp, { calls: 1, ttftMs: { p50: 800, p90: 800 }, tps: { p50: 50 } });
      }
    }
    // Tinker training rows: jsonl fences of dataset notes, defaults for omitted fields, bad rows counted rather than dropped silently
    {
      const { rowsFromNotes } = await import("../../src/research/tinker-train.ts");
      const note = 'x\n```jsonl\n{"title":"a","label":3,"split":"test"}\n{"title":"b","label":1}\nnot json\n{"title":"c"}\n```\n```json\n{"title":"z","label":0}\n```';
      const { rows, skipped } = rowsFromNotes([note], { source: "teacher" });
      assert.deepEqual(rows.map((r) => [r.title, r.split, r.source]), [["a", "test", "teacher"], ["b", "train", "teacher"]]);
      assert.equal(skipped, 2);
    }
    // Usage ledger: SDK result → stats, summary by kind/model/day and the cache hit rate
    {
      const { statsOf, UsageLedger } = await import("../../src/observers/usage-ledger.ts");
      const stats = statsOf({ total_cost_usd: 0.5, duration_ms: 1000, num_turns: 3, modelUsage: { "claude-x": { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 30, cacheCreationInputTokens: 0, costUSD: 0.5 } } });
      assert.equal(stats?.models["claude-x"]?.cacheRead, 30);
      assert.equal(statsOf({ type: "result" }), undefined);
      const dir = await mkdtemp(join(tmpdir(), "rhobot-usage-"));
      const ledger = new UsageLedger(join(dir, "u.jsonl"));
      ledger.record({ kind: "agent", threadId: "t1", eventType: "telegram.message", ...(stats as NonNullable<typeof stats>) });
      ledger.record({ kind: "annotator", threadId: "t1", ...(stats as NonNullable<typeof stats>) });
      ledger.record({ kind: "agent", at: "2020-01-01T00:00:00.000Z", ...(stats as NonNullable<typeof stats>) });
      const sum = ledger.summary(7);
      assert.equal(sum.total.runs, 2);
      assert.equal(sum.total.costUsd, 1);
      assert.equal(sum.total.cacheHitRate, 0.75);
      assert.equal(sum.byKind["annotator"]?.runs, 1);
      assert.equal(sum.byEventType["telegram.message"]?.runs, 1);
      // Regression caught: a resumed or forked session reports its running total, and the ledger added every total up as new spend
      {
        const t0 = Date.now() - 3_600_000;
        const run = (min: number, costUsd: number, eventType: string, session?: { id: string; from?: string }) => ({ kind: "agent" as const, at: new Date(t0 + min * 60_000).toISOString(), threadId: "t9", eventType, costUsd, durationMs: 30_000, numTurns: 1, models: { "claude-x": { input: 0, output: costUsd * 100, cacheRead: 0, cacheCreation: 0, costUsd } }, ...(session === undefined ? {} : { session }) });
        for (const [name, s] of [["with sessions", true], ["rows from before the session field", false]] as const) {
          const file = new UsageLedger(join(dir, `cum-${s}.jsonl`));
          const row = (min: number, cost: number, type: string, session: { id: string; from?: string }) => file.record(run(min, cost, type, s ? session : undefined));
          row(1, 4, "first", { id: "a" });
          row(2, 5, "second", { id: "a", from: "a" });
          row(3, 7, "task:second", { id: "f", from: "a" }); // a fork carries its parent's total on
          row(4, 6, "third", { id: "a", from: "a" }); // the fork's spend is not the parent's
          row(5, 3, "after-handoff", { id: "b" }); // a new session counts from zero
          const by = file.summary(7);
          assert.deepEqual(Object.fromEntries(Object.entries(by.byEventType).map(([k, b]) => [k, b.costUsd])), { first: 4, second: 1, "task:second": 2, third: 1, "after-handoff": 3 }, name);
          assert.equal(by.total.output, 1100, name);
        }
      }
      await rm(dir, { recursive: true, force: true });
    }
    // Message lint: messages of the kind rhobot actually sends must pass (no false positives), and the slips it exists
    // for must be caught; the identical resend overrides once, per thread.
    {
      const clean = [
        "배포됐어.",
        "<b>큐잉</b> 올렸어, 승인해 줘.",
        "로그는 <code>/Users/me/app/log.txt</code>에 있어.",
        "<pre>~/project/src/a.ts\n**raw**</pre> 이걸 고쳤어.",
        "원문은 <a href=\"https://example.com/a_b/c.md\">여기</a>야. https://github.com/o/r/blob/main/notes/x.md 도 봐.",
        "10*2*3 = 60이고 a*b 꼴이야.",
        "스펙 경계는 \"항상 / 먼저 물을 것 / 절대 금지\" 세 칸이야.",
        "ISBN은 판본은 나타내지만 불편해¹.\n\n[1]: https://news.hada.io/topic?id=1",
      ];
      for (const t of clean) assert.deepEqual(lintMessage(t), [], `false positive: ${t}`);
      const dirty: [string, string][] = [
        ["**배포** 됐어.", "markdown-bold"],
        ["`self_deploy`로 올렸어.", "markdown-code"],
        ["[글](https://example.com) 읽었어.", "markdown-link"],
        ["노트는 /Users/me/notes/a.md 에 있어.", "local-path"],
        ["research/links/x.md 에 정리해 뒀어.", "memory-path"],
      ];
      for (const [t, rule] of dirty) assert.deepEqual(lintMessage(t).map((h) => h.rule), [rule], `missed ${rule}: ${t}`);
      const gate = createMessageLintGate("lint-a");
      assert.throws(() => gate("**x**"), /message lint/);
      gate("**x**");
      assert.throws(() => gate("**x**"), /message lint/, "override is spent after one resend");
      assert.throws(() => createMessageLintGate("lint-b")("`y`"), /message lint/);
      createMessageLintGate("lint-b")("`y`");
    }
    // A2UI: validation, a recorded surface in the thread page and across a registry rebuild, and the action route
    assert.throws(() => validateA2ui({ version: "1.0" }), /exactly one/);
    assert.throws(() => validateA2ui({ version: "2", createSurface: {} }), /version/);
    assert.throws(() => validateA2ui({ version: "1.0", createSurface: { surfaceId: 5 } }), /createSurface/);
    assert.throws(() => validateA2ui({ version: "1.0", callRendererFunction: {} }), /not supported/);
    validateA2ui({ version: "1.0", createSurface: { surfaceId: "s1", catalogId: "https://a2ui.org/specification/v1_0/basic_catalog.json" } });
    p1.threads.recordUi(target.id, { version: "1.0", createSurface: { surfaceId: "s1", catalogId: "https://a2ui.org/specification/v1_0/basic_catalog.json" } });
    p1.threads.recordUi(target.id, { version: "1.0", updateComponents: { surfaceId: "s1", components: [{ id: "root", component: "Text", text: "hello surface" }] } });
    const threadPage = ((await (await get(panel1, `/api/threads/${target.id}/view`)).json()) as { log: string }).log;
    assert.match(threadPage, /data-surface="s1"/);
    assert.match(threadPage, /hello surface/);
    // The view carries the stream's stamp, so a thread switch (which reconnects the stream and gets the stamp pushed at
    // once) does not read the same view twice.
    const viewStamp = ((await (await get(panel1, `/api/threads/${target.id}/view`)).json()) as { stamp?: string }).stamp;
    assert.equal(typeof viewStamp, "string");
    const streamRes = await get(panel1, `/api/stream?thread=${target.id}`);
    const reader = (streamRes.body as ReadableStream<Uint8Array>).getReader();
    let sse = "";
    while (!/event: thread\ndata: [^\n]*\n/.test(sse)) sse += new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    assert.equal((JSON.parse(/event: thread\ndata: ([^\n]*)\n/.exec(sse)?.[1] ?? "{}") as { stamp?: string }).stamp, viewStamp);
    const rebuilt = new ThreadRegistry(join(dir, "threads"), () => {});
    assert.equal(rebuilt.ui(target.id).length, 2);
    const uiBody = { surfaceId: "s1", action: { name: "go", context: {} }, dataModel: { x: 1 } };
    assert.equal((await post(panel1, "/api/ui/action", { threadId: target.id, ...uiBody })).status, 200);
    assert.equal(uiCalls.length, 1);
    assert.equal(uiCalls[0]?.threadId, target.id);
    assert.deepEqual(uiCalls[0]?.action, uiBody);
    assert.equal((await post(panel1, "/api/ui/action", { threadId: "nope", ...uiBody })).status, 409);
    assert.equal((await post(panel1, "/api/ui/action", { threadId: target.id, ...uiBody }, false)).status, 401);
    await panel1.close();

    // restart: the unfinished event is replayed to the same thread and stays out of the inbox
    hang.on = false;
    seenP.length = 0;
    const p2 = mkP();
    p2.start();
    await p2.idle();
    assert.deepEqual(seenP.map((e) => [e.id, e.threadId]), [[parked[0]?.id, target.id]]);
    assert.deepEqual(p2.inbox().map((p) => p.event.id), parked.slice(1).map((e) => e.id));

    // send to a new thread, drop, and the status JSON
    schedP.add("thr", { in: "10m", text: "panel schedule" });
    const panel2 = await startPanel({ port: 0, token: "tok", deps: depsOf(p2), log: (m) => logs.push(m) });
    const newSent = (await (await post(panel2, "/api/inbox/send", { id: parked[1]?.id, newThread: true })).json()) as { threadId: string };
    assert.ok(p2.threads.has(newSent.threadId) && newSent.threadId !== target.id);
    assert.equal((await post(panel2, "/api/inbox/drop", { id: parked[2]?.id })).status, 200);
    assert.equal((await post(panel2, "/api/inbox/drop", { id: parked[2]?.id })).status, 409); // already handled
    await p2.idle();
    assert.deepEqual(seenP.map((e) => e.id).slice(1), [parked[1]?.id]);
    const state = (await (await get(panel2, "/api/state")).json()) as { inbox: { event: Event }[]; schedules: { text: string }[]; journal: { kind: string; id?: string }[]; connections: { mcp: { state: string }[]; jira: { state: string; login: { state: string } } } };
    assert.deepEqual(state.inbox.map((p) => p.event.id), [parked[3]?.id]);
    assert.deepEqual(state.schedules.map((s) => s.text), ["panel schedule"]);
    assert.ok(state.journal.some((r) => r.kind === "dropped" && r.id === parked[2]?.id));
    assert.deepEqual([state.connections.mcp[0]?.state, state.connections.jira.login.state], ["failed", "idle"]);
    const pageHtml = async (name: string) => ((await (await get(panel2, `/api/page/${name}`)).json()) as { html: string }).html;
    const statusHtml = await pageHtml("status");
    assert.ok(statusHtml.includes("Unspecified inbox") && statusHtml.includes("Deploy") && statusHtml.includes("Schedules") && statusHtml.includes("panel schedule") && statusHtml.includes('data-act="drop-all"') || statusHtml.includes("Nothing is waiting"), statusHtml);
    // Schedules read as words: cadence for common crons (others stay raw), a short headline, soonest first, runs as marks.
    assert.deepEqual([cadence("40 15 * * 1-5"), cadence("0 10 * * 1"), cadence("0 10,14 * * *"), cadence("*/5 * * * *"), cadence(undefined)], ["평일 15:40", "매주 월 10:00", "매일 10·14시", "*/5 * * * *", "한 번"]);
    assert.equal(scheduleHeadline("주간 셀프리뷰: (1) 길게 이어지는 절차"), "주간 셀프리뷰");
    {
      // A finished dispatch leaves the thread list once it has been over for a while; a running or just-ended one stays under its parent.
      const now = Date.parse("2026-12-14T12:00:00Z");
      const dsp = (id: string, finishedAt?: string) => ({ id, threadId: "P", title: id, instructions: "", startedAt: "2026-12-14T10:00:00Z", ...(finishedAt === undefined ? {} : { finishedAt }) });
      const forest = threadForest([{ id: "P", origin: { interface: "WebChat" } }], [], new Map(), [dsp("run"), dsp("fresh", "2026-12-14T11:50:00Z"), dsp("old", "2026-12-14T10:30:00Z")], now);
      assert.deepEqual(forest.live.map((r) => r.node.id), ["P", "run", "fresh"]);
      // Only a split marked as a standing channel carries channel; a carved-out job under the same parent does not.
      const split = threadForest([{ id: "P", origin: { interface: "WebChat" } }, { id: "C", origin: { interface: "WebChat" }, parent: "P", causeType: "thread.split", channel: true }, { id: "J", origin: { interface: "WebChat" }, parent: "P", causeType: "thread.split" }], [], new Map(), [], now);
      assert.deepEqual(split.live.filter((r) => r.node.channel === true).map((r) => r.node.id), ["C"]);
    }
    const schedNow = Date.parse("2026-12-10T12:00:00+09:00");
    const schedHtml = renderSchedules([
      { id: "s2", threadId: "T2", text: "later", next: "2026-12-14T10:00:00+09:00", cron: "0 10 * * 1" },
      { id: "s1", threadId: "T1", text: "sooner", next: "2026-12-10T13:00:00+09:00", cron: "0 13 * * *", runs: [{ at: "2026-12-09T13:00:00+09:00", by: "due", ok: false, note: "login expired" }] },
      { id: "s3", threadId: "T3", text: "held", next: null, cron: "0 9 * * *", paused: true },
    ], (id) => (id === "T1" ? "a thread" : undefined), schedNow);
    // Grouped by frequency (매일 before 주간), soonest first and paused last inside a group.
    assert.deepEqual(["0 * * * *", "0 8-23 * * *", "30 6 * * *", "0 10,14 * * *", "30 9 * * 1-5", "0 9 * * 1", "0 20 1 * *", undefined].map(frequency), ["매시", "매시", "매일", "매일", "평일", "주간", "월간", "한 번"]);
    assert.ok(schedHtml.indexOf(">매일<") < schedHtml.indexOf("sooner") && schedHtml.indexOf("sooner") < schedHtml.indexOf(">held<") && schedHtml.indexOf(">held<") < schedHtml.indexOf(">주간<") && schedHtml.indexOf(">주간<") < schedHtml.indexOf("later"), schedHtml);
    assert.ok(schedHtml.includes("1시간 뒤") && schedHtml.includes("오늘 13:00") && schedHtml.includes("4일 뒤") && schedHtml.includes("일시정지") && schedHtml.includes('class="bad"') && schedHtml.includes("login expired") && schedHtml.includes("a thread"), schedHtml);
    // Calendars: a weekday cron lands on Mon–Fri of this week; a 4-times-a-day cron folds into one "×4" chip per month cell.
    const weekRows = [{ id: "w", threadId: "T", text: "환율 체크: 길게", next: null, cron: "40 15 * * 1-5" }, { id: "q", threadId: "T", text: "쿼터", next: null, cron: "0 10,14,18,22 * * *" }, { id: "p", threadId: "T", text: "멈춤", next: null, cron: "0 9 * * *", paused: true as const }];
    assert.equal(occurrences(weekRows.slice(0, 1), Date.parse("2026-12-07T00:00:00+09:00"), Date.parse("2026-12-14T00:00:00+09:00")).length, 5);
    const weekHtml = renderWeek(weekRows, schedNow);
    assert.ok(weekHtml.includes("12/7 – 12/13") && weekHtml.includes("15:00") && weekHtml.includes("환율 체크") && !weekHtml.includes("멈춤"), weekHtml);
    const monthHtml = renderMonth(weekRows, schedNow);
    assert.ok(monthHtml.includes("2026년 12월") && monthHtml.includes("10:00 ×4") && monthHtml.includes('class="cal-day today"'), monthHtml);
    assert.ok(statusHtml.includes('data-act="sched-view"'), statusHtml);
    const settingsHtml = await pageHtml("settings");
    assert.ok(settingsHtml.includes("MCP servers") && settingsHtml.includes("Sources") && settingsHtml.includes("Jira login") && settingsHtml.includes("boom") && settingsHtml.includes('data-act="jira-login"'), settingsHtml);
    const journalHtml = await pageHtml("journal");
    assert.ok(journalHtml.includes("Journal, last 100") && journalHtml.includes("<table>"), journalHtml);
    // Every view path serves the one app page; the app bundle builds (Regression caught: a .tsx that does not compile reached a deploy).
    for (const path of ["/", "/status", "/settings", "/journal", `/threads/${target.id}`]) {
      const html = await (await get(panel2, path)).text();
      assert.ok(html.includes('<div id="root">') && html.includes('src="/app.js"'), `${path}: ${html.slice(0, 200)}`);
    }
    const appJs = await get(panel2, "/app.js");
    assert.equal(appJs.status, 200, await appJs.clone().text());
    assert.ok((await appJs.text()).includes("rhobot:refresh"));
    const fromApp = await get(panel2, "/app/status");
    assert.deepEqual([fromApp.status, fromApp.headers.get("location")], [302, "/status"]);
    const toNew = await get(panel2, "/threads/new");
    assert.deepEqual([toNew.status, toNew.headers.get("location")], [302, "/"]);
    // Regression caught: a chat page is served without the cookie, a typed message misses its thread or the page, an empty message is sent, or a turn's tool calls are not shown.
    assert.equal((await get(panel2, `/threads/${target.id}`, false)).status, 401);
    assert.equal((await get(panel2, "/api/threads/nope/view")).status, 404);
    assert.equal((await post(panel2, "/api/chat/send", { threadId: target.id, text: "  " })).status, 400);
    assert.equal((await post(panel2, "/api/chat/send", { threadId: target.id, text: "hello <from> web" })).status, 200);
    await p2.idle();
    assert.equal(seenP.at(-1)?.threadId, target.id);
    const viewOf = async (p: typeof panel2, id: string) => (await (await get(p, `/api/threads/${id}/view`)).json()) as { log: string; requests: { id: string }[] };
    const chatLog = (await viewOf(panel2, target.id)).log;
    assert.ok(chatLog.includes("hello &lt;from&gt; web") && chatLog.includes("jira_read"), chatLog);
    assert.ok(chatLog.indexOf("jira_read") < chatLog.indexOf("hello &lt;from&gt; web")); // the tool calls sit under the turn that made them
    // Regression caught: tool calls were folded inside the user's bubble; they are now their own surface on the agent's side.
    assert.ok(chatLog.includes('class="surface call" data-surface="call:') && !chatLog.includes("<details><summary>Tool calls"), chatLog);
    // Each tool call is its own message-like card that says what it is for; the message tools are not listed.
    {
      const e = { id: "ev1", type: "webchat.message", source: "WebChat", createdAt: new Date(0).toISOString(), payload: { text: "hi" } } as unknown as Event;
      const calls = [{ name: "mcp__rhobot__start_message", input: {} }, { name: "Edit", input: { file_path: "/a/b.ts", old_string: "x", new_string: "y", n: 2 } }, { name: "Read", input: { file_path: "/a/c.ts" } }, { name: "mcp__rhobot__send_message", input: { text: "x" } }];
      const html = renderLog([{ direction: "in", event: e }], new Map([["ev1", calls]]), false);
      // Edit then Read are one code task: one card with two steps.
      // A code card is a file tree: the edited file colored by what the edit did, the read file with an eye.
      assert.ok(html.includes('class="surface call group code" data-surface="call:ev1:0"') && !html.includes("call:ev1:1") && !html.includes("send_message") && !html.includes("start_message"), html);
      assert.ok(html.includes("코드 작업") && html.includes("&quot;name&quot;:&quot;b.ts&quot;") && html.includes("&quot;tone&quot;:&quot;change&quot;") && html.includes("&quot;eye&quot;:&quot;👁&quot;") && html.includes("📁 a/"), html);
      const { describeCall, groupCalls, editKind } = await import("../../src/panel/panel.ts");
      assert.deepEqual(editKind("Edit", { old_string: "", new_string: "a\nb" }), { tone: "add", plus: 2, minus: 0 });
      assert.deepEqual(editKind("Edit", { old_string: "a", new_string: "" }), { tone: "remove", plus: 0, minus: 1 });
      assert.deepEqual(describeCall("mcp__x__some_tool", { path: "p" }), { icon: "🔧", title: "some tool", target: "p" });
      // A reaction the thread sent is a badge on the user's message, not a row or a tool card of its own.
      {
        const u = { id: "u1", type: "webchat.message", source: "w", createdAt: new Date(0).toISOString(), payload: { text: "hi" } } as unknown as Event;
        const rx = { id: "r1", type: "reaction", source: "a", createdAt: new Date(0).toISOString(), payload: { messageId: 0, emoji: "👌" } } as unknown as Event;
        const out = renderLog([{ direction: "in", event: u }, { direction: "out", event: rx }], new Map([["u1", [{ name: "mcp__r__react", input: { emoji: "👌" } }]]]), false);
        assert.ok(out.includes('<div class="reacts"><span>👌</span></div>') && !out.includes("messageId") && !out.includes("메시지에 반응"), out);
      }
      // Looking around the code (no edits) is "파악하는 중": a line per search, reads in a row folded into one line.
      {
        const { exploreSteps } = await import("../../src/panel/panel.ts");
        const st = exploreSteps([
          { name: "Grep", input: { pattern: "purpose|browser_open|toolLabel" } },
          { name: "Read", input: { file_path: "/r/a.py" } },
          { name: "Read", input: { file_path: "/r/b.py" } },
          { name: "Grep", input: { pattern: "tool_result" } },
        ]);
        assert.deepEqual(st.map((s) => `${s.title} ${s.target}${s.chips.map((c) => `[${c.name}]`).join("")}`), ["찾기 purpose, browser_open, toolLabel", "읽기 [a.py][b.py]", "찾기 tool_result"]);
        const ex = renderLog([{ direction: "in", event: e }], new Map([["ev1", Array.from({ length: 7 }, (_, i) => ({ name: "Grep", input: { pattern: `w${i}` } }))]]), false);
        assert.ok(ex.includes("파악하는 중") && ex.includes("앞 2줄 접음") && !ex.includes("&quot;w1&quot;") && ex.includes("&quot;w6&quot;"), ex);
      }
      {
        // A self-deploy approval renders as a review card, not as rhobot's own words; an ordinary message stays a message.
        const ev = (id: string, text: string) => ({ direction: "out" as const, event: { id, type: "message", source: "rhobot", createdAt: Date.now(), payload: { text } } as unknown as Parameters<typeof renderLog>[0][number]["event"] });
        const card = renderLog([ev("d1", "rhobot self-deploy 스택 2층 (●를 승인하면 아래 층도 함께 배포돼)\n● abc 고침\n○ def 아래")], new Map(), false);
        assert.ok(card.includes("msg out deploy") && card.includes("스택 2층") && card.includes("● abc 고침"), card);
        // The expect / rollback / review lines are label-value rows, not part of the layer text.
        const rows = renderLog([ev("d3", "rhobot self-deploy\n● abc 고침 (1 file +1 −1)\n기대: 카드가 보인다\n되돌릴 신호: 안 보인다\n리뷰 등급: 사람")], new Map(), false);
        assert.ok(rows.includes("<dt>기대</dt><dd>카드가 보인다</dd>") && rows.includes("<dt>리뷰 등급</dt><dd>사람</dd>") && !/class="text">[^<]*기대:/.test(rows), rows);
        const plain = renderLog([ev("d2", "배포 올렸어, rhobot self-deploy 승인해 줘")], new Map(), false);
        assert.ok(!plain.includes("deploy-head"), plain);
        // The log carries a date rule above its first message and where it crosses into a new KST day, not between same-day messages.
        const at = (id: string, iso: string) => ({ direction: "out" as const, event: { id, type: "message", source: "rhobot", createdAt: Date.parse(iso), payload: { text: id } } as unknown as Parameters<typeof renderLog>[0][number]["event"] });
        const days = renderLog([at("a", "2026-12-20T10:00:00+09:00"), at("b", "2026-12-20T23:59:00+09:00"), at("c", "2026-12-21T00:01:00+09:00")], new Map(), false);
        assert.equal(days.match(/class="day-rule"/g)?.length, 2, days);
        assert.ok(days.indexOf("day-rule") < days.indexOf(">a<") && /21일[^<]*<\/span><\/div><div class="msg out"><div class="text">c/.test(days), days);
      }
      // A page measurement is "verb object": the verb and its purpose, never the raw script.
      assert.deepEqual(describeCall("mcp__r__browser_eval", { expression: "(() => 1)()", purpose: "카드 너비 재기" }), { icon: "🧮", title: "검사하기", target: "카드 너비 재기" });
      // A browser step's result sits under it (a page title, a screenshot thumbnail); other tools' acknowledgements stay hidden, errors show.
      {
        const { resultView } = await import("../../src/panel/panel.ts");
        assert.deepEqual(resultView({ name: "mcp__r__browser_open", input: {}, result: { text: '{"id":"t1","title":"rhobot"}' } }), { result: "→ rhobot" });
        assert.deepEqual(resultView({ name: "mcp__r__browser_screenshot", input: {}, result: { text: "saved", image: "data:image/png;base64,AA" } }), { shot: "data:image/png;base64,AA" });
        assert.deepEqual(resultView({ name: "mcp__r__send_message", input: {}, result: { text: "Message sent." } }), {});
        // A page check shows only whether it matched what was expected, never its output.
        assert.deepEqual(resultView({ name: "mcp__r__browser_eval", input: {}, result: { text: "matched: false (expected true)\nfalse" } }), { mark: "✗", tone: "remove" });
        assert.deepEqual(resultView({ name: "mcp__r__browser_eval", input: {}, result: { text: '{"w":3}' } }), {});
        assert.deepEqual(resultView({ name: "Read", input: {}, result: { text: "boom", error: true } }), { result: "⚠ boom" });
        const card = renderLog([{ direction: "in", event: e }], new Map([["ev1", [{ name: "mcp__r__browser_open", input: { url: "http://x.localhost" }, result: { text: '{"title":"T"}' } }]]]), false);
        assert.ok(card.includes("→ T") && card.includes("&quot;title&quot;:&quot;열기&quot;"), card);
      }
      // Related tools called in a row are one task; a switch to another task starts the next card.
      const seq = ["mcp__r__browser_open", "mcp__r__browser_eval", "mcp__r__browser_screenshot", "Read", "Edit", "mcp__r__browser_screenshot", "mcp__r__react", "mcp__r__react"].map((name) => ({ name }));
      assert.deepEqual(groupCalls(seq).map((g) => g.length), [3, 2, 1, 2]);
      const only = renderLog([{ direction: "in", event: e }], new Map([["ev1", [calls[0], calls[3]] as typeof calls]]), false);
      assert.ok(!only.includes("call:ev1"), only);
      // Regression caught: a deploy result (or any non-user event) was drawn as the user's own bubble.
      const dep = { id: "ev3", type: "deploy.succeeded", source: "Supervisor", createdAt: new Date(0).toISOString(), payload: { sha: "abc" } } as unknown as Event;
      const mixed = renderLog([{ direction: "in", event: e }, { direction: "in", event: dep }], new Map(), false);
      // Known system events are said in words (deploy, idle compaction), not their type name; unknown ones keep the generic line.
      assert.ok(mixed.includes('class="msg in"') && mixed.includes('<div class="msg sys ok">') && mixed.includes("🚀 배포됐어 · <code>abc</code>") && !mixed.includes(">deploy.succeeded"), mixed);
      {
        const ev = (type: string, payload: unknown) => ({ id: `s-${type}`, type, source: "X", createdAt: new Date(0).toISOString(), payload }) as unknown as Event;
        const failed = renderLog([{ direction: "in", event: ev("deploy.failed", { sha: "abcdef12", stage: "typecheck", reason: "TS2322 <x>", logTail: "line" }) }], new Map(), false);
        assert.ok(failed.includes('<details class="msg sys bad"') && failed.includes("❌ 배포 실패 · typecheck") && failed.includes("TS2322 &lt;x&gt;") && failed.includes("<pre>line</pre>"), failed);
        const idle = renderLog([{ direction: "in", event: ev("thread.idle", { mode: "handoff" }) }], new Map(), false);
        assert.ok(idle.includes("새 세션으로 넘겼어") && !idle.includes("<details"), idle);
        const other = renderLog([{ direction: "in", event: ev("rss.item", { title: "T" }) }], new Map(), false);
        assert.ok(other.includes(">rss.item · "), other);
      }
      // Regression caught: an event without text (rss.item) was drawn as a raw JSON <pre> instead of a surface with its title and link.
      // A pasted image is saved, rides in the text as a mark, and shows as an image (not the mark) in the user's bubble; a typed mark is not trusted.
      {
        const { saveUpload, IMAGE_MARK } = await import("../../src/panel/panel.ts");
        const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
        const saved = saveUpload(join(tmp, "uploads"), png);
        assert.ok(saved !== undefined && saved.endsWith(".png") && saveUpload(join(tmp, "uploads"), "data:text/html;base64,PGI+") === undefined);
        const imgEv = { id: "ev5", type: "webchat.message", source: "WebChat", createdAt: new Date(0).toISOString(), payload: { text: `look\n[이미지: ${saved}]` } } as unknown as Event;
        const imgHtml = renderLog([{ direction: "in", event: imgEv }], new Map(), false);
        assert.ok(imgHtml.includes('<div class="text">look</div><img class="shot"') && !imgHtml.includes("[이미지:"), imgHtml);
        assert.equal("x [이미지: /etc/a.png]".replace(IMAGE_MARK, ""), "x ");
      }
      // Any attached file is saved under its own name; a zip is also unpacked (no escaping the folder); a typed mark is stripped.
      {
        const { saveBlob, FILE_MARK } = await import("../../src/panel/panel.ts");
        const { readFileSync: rf } = await import("node:fs");
        const { Readable } = await import("node:stream");
        const txt = await saveBlob(join(tmp, "uploads"), "../notes.csv", Readable.from([Buffer.from("a,b")]));
        // Regression caught: a file over the old 12MB/16MB caps was dropped; an upload streams to disk at any size.
        const big = await saveBlob(join(tmp, "uploads"), "big.bin", Readable.from(Array.from({ length: 20 }, () => Buffer.alloc(1024 * 1024))));
        assert.ok(big.endsWith(`(${20 * 1024 * 1024} bytes)]`), big);
        const txtPath = /^\[파일: (\S+) \(3 bytes\)\]$/.exec(txt ?? "")?.[1];
        assert.ok(txtPath?.endsWith("/notes.csv") && rf(txtPath, "utf8") === "a,b", txt);
        // a stored (uncompressed) zip with one entry under a folder and one trying to climb out
        const entry = (name: string, body: string, at: number) => {
          const n = Buffer.from(name), d = Buffer.from(body);
          const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt32LE(d.length, 18); local.writeUInt32LE(d.length, 22); local.writeUInt16LE(n.length, 26);
          const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt32LE(d.length, 20); central.writeUInt32LE(d.length, 24); central.writeUInt16LE(n.length, 28); central.writeUInt32LE(at, 42);
          return { local: Buffer.concat([local, n, d]), central: Buffer.concat([central, n]) };
        };
        const a = entry("boards/2026-11-02.jsonl", "{}", 0);
        const b = entry("../../evil.txt", "x", a.local.length);
        const cd = Buffer.concat([a.central, b.central]);
        const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(2, 8); eocd.writeUInt16LE(2, 10); eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(a.local.length + b.local.length, 16);
        const zip = Buffer.concat([a.local, b.local, cd, eocd]);
        const line = await saveBlob(join(tmp, "uploads"), "old.zip", Readable.from([zip]));
        const out = /풀린 폴더 (\S+) \(2개\)\]$/.exec(line ?? "")?.[1];
        assert.ok(out?.endsWith("/old") && rf(join(out, "boards/2026-11-02.jsonl"), "utf8") === "{}" && rf(join(out, "evil.txt"), "utf8") === "x", line);
        assert.equal("hi\n[파일: /etc/passwd (1 bytes)]".replace(FILE_MARK, ""), "hi");
      }
      const rss = { id: "ev4", type: "rss.item", source: "Watch", createdAt: new Date(0).toISOString(), payload: { url: "https://f.io/rss", title: "A post", link: "https://f.io/p/1", published: "2026-12-07" } } as unknown as Event;
      const rssHtml = renderLog([{ direction: "in", event: rss }], new Map(), false);
      assert.ok(rssHtml.includes('class="surface event" data-surface="event:ev4"') && rssHtml.includes("openUrl") && !rssHtml.includes("<pre>"), rssHtml);
    }
    // Regression caught: the panel app (built on first request, outside typecheck's reach) fails to bundle, e.g. a browser
    // dependency that does not resolve, and the chat page comes up blank; or the composer is not the editor any more.
    {
      const { appBundle } = await import("../../src/panel/bundle.ts");
      const js = await appBundle();
      assert.ok(js.length > 10_000 && js.includes("cm-mention") && js.includes("Message rhobot"), "panel bundle lacks the composer editor");
    }
    // Regression caught: an @owner/repo mention is not found or not shown as a chip, a plain a/b or an e-mail is taken for one, or the chat script no longer parses.
    {
      const { repoMentions, chipMentions } = await import("../../src/panel/mentions.ts");
      assert.deepEqual(repoMentions("see @acme/rhobot. and @Acme/rhobot, and/or me@x.io/y"), [{ kind: "github-repo", repo: "acme/rhobot" }]);
      assert.equal(
        chipMentions("hi @a/b."),
        `hi <a class="mention" data-repo="a/b" href="https://github.com/a/b" target="_blank" rel="noopener noreferrer" title="GitHub repo a/b">@a/b</a>.`,
      );
      // #<id> mentions of threads: found once each; not a heading, an HTML entity, a URL fragment, or a longer hex run.
      const { threadMentions } = await import("../../src/panel/mentions.ts");
      assert.deepEqual(threadMentions("debug #0a1b2c3d, again #0a1b2c3d and (#abcdef01)"), [{ kind: "thread", id: "0a1b2c3d" }, { kind: "thread", id: "abcdef01" }]);
      assert.deepEqual(threadMentions("## heading &#12345678; x/#0a1b2c3d a#0a1b2c3d #0a1b2c3dff #0a1b2c3"), []);
      assert.equal(chipMentions("see #0a1b2c3d."), `see <a class="mention" data-thread="0a1b2c3d" href="/threads/0a1b2c3d" title="Open the mentioned thread">#0a1b2c3d</a>.`);
      const e = { id: "ev2", type: "webchat.message", source: "WebChat", createdAt: new Date(0).toISOString(), payload: { text: "look at @o/r <x>" } } as unknown as Event;
      const html = renderLog([{ direction: "in", event: e }], new Map(), false);
      assert.ok(html.includes(`<a class="mention" data-repo="o/r" href="https://github.com/o/r"`) && html.includes("&lt;x&gt;"), html);
      // The thread's own Telegram-HTML message renders its tags, keeps anything else escaped and closes what it left open.
      const outEv = { id: "ev3", type: "message", source: "AgentThread", createdAt: new Date(0).toISOString(), payload: { text: `<b>배포</b>됐어 <code>a&amp;b</code> &lt;b&gt; <script>x</script> <a href="https://x.io/?a=1&amp;b=2">l</a> <i>open` } } as unknown as Event;
      const outHtml = renderLog([{ direction: "out", event: outEv }], new Map(), false);
      assert.ok(outHtml.includes("<b>배포</b>됐어 <code>a&amp;b</code> &lt;b&gt; &lt;script&gt;x&lt;/script&gt; <a href=\"https://x.io/?a=1&amp;b=2\" target=\"_blank\" rel=\"noreferrer\">l</a> <i>open</i>"), outHtml);
    }
    // A thread's view carries its own requests, not other threads'; the sidebar counts them.
    const pChat = await startPanel({ port: 0, token: "tok", deps: { ...depsOf(p2), requests: () => [{ id: "rq1", threadId: target.id, kind: "decision" as const, question: "ship it?", options: ["yes", "no"] }, { id: "rq2", threadId: "other", kind: "input" as const, question: "elsewhere?" }] }, log: (m) => logs.push(m) });
    assert.deepEqual((await viewOf(pChat, target.id)).requests.map((r) => r.id), ["rq1"]);
    const side = (await (await get(pChat, "/api/sidebar")).json()) as { live: unknown[]; ended: unknown[]; waiting: Record<string, number> };
    assert.equal(side.waiting[target.id], 1);
    await pChat.close();
    // Regression caught: archiving an idle open thread from the sidebar leaves the thread open.
    assert.ok(JSON.stringify(side.live).includes(newSent.threadId), JSON.stringify(side.live));
    const archived = await post(panel2, "/api/threads/close", { id: newSent.threadId });
    assert.deepEqual([archived.status, await archived.json()], [200, { ok: true, result: "archived" }]);
    assert.ok(!p2.threads.has(newSent.threadId) && p2.endedThreads(20).some((t) => t.id === newSent.threadId));
    assert.equal((await post(panel2, "/api/threads/close", { id: newSent.threadId })).status, 409); // no longer open
    // Regression caught: an ended thread's page 404s (its journal moved to archive/threads), or a message typed there is lost.
    p2.threads.archive(target.id, join(dir, "archive", "threads"));
    const endedLog = (await viewOf(panel2, target.id)).log;
    assert.ok(endedLog.includes("hello &lt;from&gt; web") && endedLog.includes("This thread ended"), endedLog);
    const sideEnded = (await (await get(panel2, "/api/sidebar")).json()) as { ended: unknown[] };
    assert.ok(JSON.stringify(sideEnded.ended).includes(target.id), JSON.stringify(sideEnded.ended));
    // Regression caught: the supervisor's health probe is refused for want of the panel cookie, so every deploy rolls back.
    const health = await get(panel2, "/healthz", false);
    assert.deepEqual([health.status, await health.text()], [200, "ok"]);
    const resumed = (await (await post(panel2, "/api/chat/send", { threadId: target.id, text: "again" })).json()) as { threadId: string };
    assert.ok(p2.threads.has(resumed.threadId) && resumed.threadId !== target.id);
    await p2.idle();
    await panel2.close();
    assert.deepEqual(new Orchestrator({ router: new ScriptedRouter(() => "Unspecified"), interfaces: () => [], threadHandler: handlerP, unspecifiedFile: join(dir, "u.jsonl"), dataDir: dir, log: (m) => logs.push(m) }).inbox().map((p) => p.event.id), [parked[3]?.id]);
  }

  passed = true;
} finally {
  await finish(passed);
}
