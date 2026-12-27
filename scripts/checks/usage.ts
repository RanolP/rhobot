// Checks: how much context a session uses and what a thread does about it. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { createConsole } from "../../src/interfaces/console.ts";
import { createTokenUsageObserver } from "../../src/observers/token-usage.ts";
import { Orchestrator } from "../../src/orchestrator/orchestrator.ts";
import { ScriptedRouter } from "../../src/router/scripted.ts";
import { CONTINUE_EVENT, CONTINUE_PROMPT, createAgentThread, type AgentBackend } from "../../src/threads/agent-thread.ts";
import { finish, logs, tmp } from "../check-light.ts";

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

  passed = true;
} finally {
  await finish(passed);
}
