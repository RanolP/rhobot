// Checks: what a thread runs beside its own turns: background tasks and background reviews. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AgentCatalog, NEXUS_TASK_PROMPT, PromptStore } from "../../src/agents/agents.ts";
import { createConsole } from "../../src/interfaces/console.ts";
import { Orchestrator } from "../../src/orchestrator/orchestrator.ts";
import { ScriptedRouter } from "../../src/router/scripted.ts";
import { createAgentThread, REVIEW_PROMPT, type AgentBackend } from "../../src/threads/agent-thread.ts";
import { finish, logs, tmp } from "../check-light.ts";

/** A task or review is started within the turn; what it does once its fake backend answers is done by the next macrotask. */
const settled = () => new Promise((resolve) => setImmediate(resolve));

let passed = false;
try {
  // dt. Regression caught: a fresh dispatch still forks the thread's session (and so inherits its full context), or a plain one
  // no longer does; or a dispatch cannot list schedules (its thread's by default) and threads, or can add a schedule.
  {
    const dtListed: unknown[] = [];
    const dtRuns: { prompt: string; sessionId?: string; fork?: boolean }[] = [];
    const dtDone: string[] = [];
    const dtBackend: AgentBackend = {
      async run({ prompt, sessionId, fork, tools }) {
        if (prompt.startsWith("[background task")) {
          dtRuns.push({ prompt, ...(sessionId === undefined ? {} : { sessionId }), ...(fork === undefined ? {} : { fork }) });
          if (fork === true) {
            dtListed.push(tools.listSchedules(), tools.listSchedules("other"), tools.listThreads().map((t) => t.id));
            assert.throws(() => tools.schedule({ text: "x", in: "1h" }), /background task/);
          }
          return { sessionId: "dt-task", text: "report", usage: {} };
        }
        if (sessionId !== undefined) {
          tools.delegate?.("plain", "read one");
          tools.delegate?.("fresh", "read many", true);
        }
        return { sessionId: "dt-s", text: "", usage: {} };
      },
    };
    const dtDir = join(tmp, "dispatch-dt");
    const dtOrch: Orchestrator = new Orchestrator({ router: new ScriptedRouter(() => "새 스레드"), interfaces: () => [], builtinInterfaces: [createConsole(() => {})], threadHandler: createAgentThread(dtBackend, { scheduler: { add: () => { throw new Error("added"); }, list: (id: string) => [`of ${id}`], cancel: () => false } as never, threads: { list: () => dtOrch.threads.list(), lastActivity: () => undefined }, tasks: { max: 3, done: (_threadId, r) => { dtDone.push(`${r.title}:${r.text}`); } } }), unspecifiedFile: join(dtDir, "u.jsonl"), dataDir: dtDir, log: (m) => logs.push(m) });
    dtOrch.start();
    dtOrch.submit("Console", { type: "stdin", payload: "one" });
    await dtOrch.idle();
    const [dtThread] = dtOrch.threads.list();
    assert.ok(dtThread);
    dtOrch.submit("Console", { type: "stdin", payload: "two", threadId: dtThread.id });
    await dtOrch.idle();
    await settled();
    const [plain, fresh] = dtRuns;
    assert.equal(dtRuns.length, 2);
    assert.deepEqual([plain?.sessionId, plain?.fork], ["dt-s", true]);
    assert.deepEqual([fresh?.sessionId, fresh?.fork], [undefined, undefined]);
    assert.ok(fresh?.prompt.includes("you do not see its conversation") && fresh.prompt.includes("read many"));
    assert.deepEqual(dtDone.sort(), ["fresh:report", "plain:report"]);
    assert.deepEqual(dtListed, [[`of ${dtThread.id}`], ["of other"], [dtThread.id]]);
    assert.equal(dtOrch.threads.session(dtThread.id)?.sessionId, "dt-s");
  }

  // dh. Regression caught: a handoff document that forgot a running dispatch left the new session unaware of it, so it started the
  // same work again; exit and the idle judge were not told of running work either.
  {
    const dhPrompts: string[] = [];
    const dhHolds: string[][] = [];
    const dhIds: string[] = [];
    let dhFinish: () => void = () => undefined;
    const dhRunning = new Promise<void>((r) => { dhFinish = r; });
    const dhBackend: AgentBackend = {
      async run({ prompt, sessionId, tools }) {
        if (prompt.startsWith("[background task")) {
          await dhRunning;
          return { sessionId: "dh-task", text: "report", usage: {} };
        }
        dhPrompts.push(prompt);
        if (prompt.includes("start")) dhIds.push(tools.delegate?.("링크 읽기", "read it", true).id ?? "");
        dhHolds.push(tools.holds?.() ?? []);
        tools.handoff("DOC");
        return { sessionId: sessionId ?? "dh-s", text: "", usage: {} };
      },
    };
    const dhDir = join(tmp, "handoff-dh");
    let dhCode: { id: string; title: string }[] = [{ id: "ct_9", title: "고치기" }];
    const dhOrch: Orchestrator = new Orchestrator({ router: new ScriptedRouter(() => "새 스레드"), interfaces: () => [], builtinInterfaces: [createConsole(() => {})], threadHandler: createAgentThread(dhBackend, { runningCode: () => dhCode, requests: { open: () => { throw new Error("asked"); }, all: () => [{ id: "rq1", threadId: dhOrch.threads.list()[0]?.id ?? "", kind: "input", question: "어느 쪽?" }, { id: "rq2", threadId: "other", kind: "input", question: "남의 질문" }] }, tasks: { max: 3, done: () => {} } }), unspecifiedFile: join(dhDir, "u.jsonl"), dataDir: dhDir, log: (m) => logs.push(m) });
    dhOrch.start();
    dhOrch.submit("Console", { type: "rss.item", payload: "start" });
    await dhOrch.idle();
    const [dhThread] = dhOrch.threads.list();
    assert.ok(dhThread);
    assert.ok(dhIds[0] !== undefined && dhIds[0] !== "");
    assert.ok(dhHolds[0]?.some((h) => h.includes(dhIds[0]!)) && dhHolds[0].some((h) => h.includes("ct_9")), JSON.stringify(dhHolds[0]));
    dhOrch.submit("Console", { type: "rss.item", payload: "next", threadId: dhThread.id });
    await dhOrch.idle();
    const opened = dhPrompts[1] ?? "";
    assert.ok(opened.includes("DOC") && opened.includes(`delegate_task ${dhIds[0]}: 링크 읽기`) && opened.includes("code_task ct_9: 고치기") && opened.includes("rq1: 어느 쪽?"), opened);
    assert.ok(!opened.includes("rq2"), "another thread's request is not listed");
    // Finished work is not listed any more.
    dhFinish();
    dhCode = [];
    await settled();
    dhOrch.submit("Console", { type: "rss.item", payload: "later", threadId: dhThread.id });
    await dhOrch.idle();
    assert.ok(dhPrompts[2]?.includes("DOC") && !dhPrompts[2].includes("도는 중"), dhPrompts[2]);
    await dhOrch.stop();
  }

  // dn. Regression caught: a nexus dispatch forks the thread's session (its private conversation would leave for Fireworks),
  // runs on the thread's own agent, or carries rhobot's prompt; or its report does not say which model answered.
  {
    const dnRuns: { model?: string; prompt?: string; sessionId?: string; fork?: boolean }[] = [];
    const dnDone: string[] = [];
    const dnBackend: AgentBackend = {
      async run({ prompt, sessionId, fork, agent, tools }) {
        if (prompt.startsWith("[background task")) {
          dnRuns.push({ ...(agent === undefined ? {} : { model: agent.model, prompt: agent.systemPrompt }), ...(sessionId === undefined ? {} : { sessionId }), ...(fork === undefined ? {} : { fork }) });
          return { sessionId: "dn-task", text: "report", usage: {}, stats: { costUsd: 0, durationMs: 2000, numTurns: 1, models: {}, calls: [{ model: "glm-5p3", out: 1, think: 0, vis: 1 }] } };
        }
        // The thread is open on its own agent, so only the note on its event can send the feed's reading to the agent on trial.
        if (sessionId !== undefined && prompt.includes("[시험 기간: nexus")) tools.delegate?.("open", "read https://example.com", false, true);
        return { sessionId: "dn-s", text: "", usage: {} };
      },
    };
    const dnDir = join(tmp, "dispatch-dn");
    const dnPrompt = join(tmp, "dn-prompt.md");
    await writeFile(dnPrompt, "private base prompt");
    const dnAgents = new AgentCatalog({ dir: join(tmp, "agents-dn-none"), nexusReady: () => true });
    const dnOrch: Orchestrator = new Orchestrator({ router: new ScriptedRouter(() => "새 스레드"), interfaces: () => [], builtinInterfaces: [createConsole(() => {})], threadHandler: createAgentThread(dnBackend, { agents: { resolve: (id: string) => dnAgents.resolve(id, dnPrompt), trials: () => dnAgents.trials(Date.parse("2026-12-28T12:00+09:00")), prompts: new PromptStore(join(dnDir, "prompts")) }, tasks: { max: 3, done: (_threadId, r) => { dnDone.push(r.text); } } }), unspecifiedFile: join(dnDir, "u.jsonl"), dataDir: dnDir, log: (m) => logs.push(m) });
    dnOrch.start();
    dnOrch.submit("Console", { type: "stdin", payload: "one" });
    await dnOrch.idle();
    const [dnThread] = dnOrch.threads.list();
    assert.ok(dnThread);
    dnOrch.submit("Console", { type: "rss.item", payload: { link: "https://example.com" }, threadId: dnThread.id });
    await dnOrch.idle();
    await settled();
    assert.deepEqual(dnRuns, [{ model: "nexus", prompt: NEXUS_TASK_PROMPT }]);
    assert.match(dnDone[0] ?? "", /^report\n\n\[nexus\] models: glm-5p3 ×1 · 2s/);
  }

  // br. Regression caught: the background review runs in the live session instead of a fork, on every turn instead of every
  // n-th user turn, can reach the user, records its fork as the thread's session, or a failing review breaks the thread.
  {
    const brRuns: { prompt: string; sessionId?: string; fork?: boolean }[] = [];
    const brShown: string[] = [];
    let brReviewTried: string | undefined;
    const brBackend: AgentBackend = {
      async run({ prompt, sessionId, fork, tools }) {
        brRuns.push({ prompt, ...(sessionId === undefined ? {} : { sessionId }), ...(fork === undefined ? {} : { fork }) });
        if (prompt === REVIEW_PROMPT) {
          try { tools.sendMessage("leak"); } catch (error) { brReviewTried = String(error); }
          if (brRuns.filter((r) => r.prompt === REVIEW_PROMPT).length === 2) throw new Error("review boom");
          return { sessionId: "br-fork", text: "", usage: {} };
        }
        tools.sendMessage("ok");
        return { sessionId: "br-s", text: "", usage: {} };
      },
    };
    const brDir = join(tmp, "review-br");
    const brLogs: string[] = [];
    const brOrch: Orchestrator = new Orchestrator({ router: new ScriptedRouter(() => "새 스레드"), interfaces: () => [], builtinInterfaces: [createConsole((s) => brShown.push(s))], threadHandler: createAgentThread(brBackend, { review: { every: 2, log: (m) => brLogs.push(m) } }), unspecifiedFile: join(brDir, "u.jsonl"), dataDir: brDir, log: (m) => logs.push(m) });
    brOrch.start();
    const settle = async () => { await settled(); await brOrch.idle(); };
    brOrch.submit("Console", { type: "stdin", payload: "one" });
    await brOrch.idle();
    const [brThread] = brOrch.threads.list();
    assert.ok(brThread);
    await settle();
    assert.equal(brRuns.some((r) => r.prompt === REVIEW_PROMPT), false); // first user turn: no review yet
    brOrch.submit("Console", { type: "stdin", payload: "two", threadId: brThread.id });
    await brOrch.idle();
    await settle();
    const reviews = brRuns.filter((r) => r.prompt === REVIEW_PROMPT);
    assert.deepEqual(reviews, [{ prompt: REVIEW_PROMPT, sessionId: "br-s", fork: true }]);
    assert.ok(brReviewTried?.includes("background review"));
    assert.equal(brShown.some((s) => s.includes("leak")), false);
    assert.equal(brOrch.threads.session(brThread.id)?.sessionId, "br-s"); // the fork never becomes the thread's session
    // A non-user event does not count; the 4th user turn reviews again, and its failure is only logged.
    brOrch.submit("Console", { type: "schedule.fired", payload: "tick", threadId: brThread.id });
    await brOrch.idle();
    for (const p of ["three", "four"]) { brOrch.submit("Console", { type: "stdin", payload: p, threadId: brThread.id }); await brOrch.idle(); }
    await settle();
    assert.equal(brRuns.filter((r) => r.prompt === REVIEW_PROMPT).length, 2);
    assert.ok(brLogs.some((m) => m.includes("review boom")));
    brOrch.submit("Console", { type: "stdin", payload: "five", threadId: brThread.id });
    await brOrch.idle();
    assert.equal(brRuns.at(-1)?.prompt.includes("five"), true);
  }
  passed = true;
} finally {
  await finish(passed);
}
