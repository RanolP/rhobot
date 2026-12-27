// Checks: what a sleeping thread with a large context does (compact, hand off, end). Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { mock } from "node:test";
import { createConsole } from "../../src/interfaces/console.ts";
import { Transcript } from "../../src/memory/transcript.ts";
import { Orchestrator } from "../../src/orchestrator/orchestrator.ts";
import { ThreadRegistry } from "../../src/orchestrator/threads.ts";
import { ScriptedRouter } from "../../src/router/scripted.ts";
import { Scheduler } from "../../src/scheduler/scheduler.ts";
import { createAgentThread, IDLE_EVENT, IDLE_HANDOFF_PROMPT, IDLE_JUDGE_PROMPT, idleHoldsLine, idleModeFor, splitSchedulesLine, type AgentBackend, type IdleCompaction } from "../../src/threads/agent-thread.ts";
import { finish, logs, tmp } from "../check-light.ts";

// The idle timer is the subject, so the clock is ours: a wake fires when a scenario passes its time, never sooner or later.
mock.timers.enable({ apis: ["setTimeout"] });
/** The thread sleeps through its idle time (afterMs 30) and whatever that wakes runs to its end. */
const asleep = async (orch: Orchestrator) => {
  mock.timers.tick(31);
  await orch.idle();
};

let passed = false;
try {
  // ic. Regression caught: a sleeping thread with a large context is never compacted, the compaction runs in a new session
  // instead of the sleeping one, a wake arriving first does not cancel it, a compaction re-arms itself (a loop), or a small context compacts.
  {
    const icPrompts: { prompt: string; sessionId?: string }[] = [];
    const icCosts: [boolean, number][] = [];
    let icUsed = 50_000;
    const icBackend: AgentBackend = {
      async run({ prompt, sessionId }) {
        icPrompts.push({ prompt, ...(sessionId === undefined ? {} : { sessionId }) });
        // 40k after compacting is still above minTokens: only the no-re-arm rule stops a compaction loop.
        const compact = prompt.startsWith("/compact");
        return { sessionId: "ic-s", text: "", usage: {}, usedTokens: compact ? 40_000 : icUsed, stats: { costUsd: compact ? 1 : prompt.startsWith(IDLE_JUDGE_PROMPT) ? 2 : 0, durationMs: 0, numTurns: 1, models: {} } };
      },
    };
    const icDir = join(tmp, "idle-ic");
    const icIdle: IdleCompaction = { afterMs: 30, minTokens: 30_000, wake: (threadId, mode) => { if (icOrch.threads.has(threadId)) icOrch.submit("IdleCompactor", { type: IDLE_EVENT, threadId, payload: { mode } }); } };
    const icOrch: Orchestrator = new Orchestrator({ router: new ScriptedRouter(() => "새 스레드"), interfaces: () => [], builtinInterfaces: [createConsole(() => {})], threadHandler: createAgentThread(icBackend, { idle: icIdle, onRunStats: (row) => icCosts.push([row.eventType === IDLE_EVENT, row.stats.costUsd]) }), unspecifiedFile: join(icDir, "u.jsonl"), dataDir: icDir, log: (m) => logs.push(m) });
    icOrch.start();
    const settle = () => asleep(icOrch);
    icOrch.submit("Console", { type: "stdin", payload: "big" });
    await icOrch.idle();
    const [icThread] = icOrch.threads.list();
    assert.ok(icThread);
    await settle();
    // The wake first judges (same session) whether the thread is over; it goes on, so it compacts.
    const icKind = (p: { prompt: string }) => (p.prompt.startsWith("/compact") ? "compact" : p.prompt.startsWith(IDLE_JUDGE_PROMPT) ? "judge" : "turn");
    assert.deepEqual(icPrompts.map((p) => [icKind(p), p.sessionId]), [["turn", undefined], ["judge", "ic-s"], ["compact", "ic-s"]]);
    // Both of the wake's model runs are in the usage ledger, the judging one too.
    assert.deepEqual(icCosts, [[false, 0], [true, 2], [true, 1]]);
    await settle(); // the compaction armed nothing
    assert.equal(icPrompts.length, 3);
    // A turn whose wake comes before the timer: the timer is cleared, and the following turn arms it anew.
    icOrch.submit("Console", { type: "stdin", payload: "again", threadId: icThread.id });
    await icOrch.idle();
    mock.timers.tick(20); // not yet its time
    assert.equal(icPrompts.length, 4);
    icOrch.submit("Console", { type: "stdin", payload: "again2", threadId: icThread.id });
    await icOrch.idle();
    mock.timers.tick(20); // past the first timer's time, not the second's
    await icOrch.idle();
    assert.equal(icPrompts.length, 5);
    await settle();
    assert.deepEqual(icPrompts.slice(3).map(icKind), ["turn", "turn", "judge", "compact"]);
    icUsed = 10_000;
    icOrch.submit("Console", { type: "stdin", payload: "small", threadId: icThread.id });
    await icOrch.idle();
    await settle();
    assert.equal(icPrompts.at(-1)?.prompt.includes("small"), true);
    await icOrch.stop();
  }

  // ie. Regression caught: a quiet thread that is over gets compacted (or handed off) instead of ending, or the idle judgement can message the user.
  {
    for (const mode of ["compact", "handoff"] as const) {
      const iePrompts: string[] = [];
      let ieSent: unknown;
      const ieBackend: AgentBackend = {
        async run({ prompt, sessionId, tools }) {
          iePrompts.push(prompt);
          if (prompt.startsWith(IDLE_JUDGE_PROMPT) || prompt.startsWith(IDLE_HANDOFF_PROMPT)) {
            try { tools.sendMessage("몰래"); } catch (error) { ieSent = error; }
            tools.exit();
          }
          return { sessionId: sessionId ?? "ie-s", text: "", usage: {}, usedTokens: mode === "handoff" ? 150_000 : 50_000 };
        },
      };
      const ieDir = join(tmp, `idle-ie-${mode}`);
      const ieIdle: IdleCompaction = { afterMs: 30, minTokens: 30_000, handoffTokens: 100_000, wake: (threadId, m) => { if (ieOrch.threads.has(threadId)) ieOrch.submit("IdleCompactor", { type: IDLE_EVENT, threadId, payload: { mode: m } }); } };
      const ieOrch: Orchestrator = new Orchestrator({ router: new ScriptedRouter(() => "새 스레드"), interfaces: () => [], builtinInterfaces: [createConsole(() => {})], threadHandler: createAgentThread(ieBackend, { idle: ieIdle }), unspecifiedFile: join(ieDir, "u.jsonl"), dataDir: ieDir, log: (m) => logs.push(m) });
      ieOrch.start();
      ieOrch.submit("Console", { type: "stdin", payload: "끝난 얘기" });
      await ieOrch.idle();
      await asleep(ieOrch);
      assert.deepEqual(iePrompts.slice(1).map((p) => p.startsWith(mode === "handoff" ? IDLE_HANDOFF_PROMPT : IDLE_JUDGE_PROMPT)), [true], `${mode}: no /compact after exit`);
      // The judge gets the facts of what still points at the thread (here nothing), not just a rule to remember them.
      assert.match(iePrompts[1] ?? "", /Nothing scheduled, running or awaiting an answer/);
      assert.match(String(ieSent), /idle housekeeping/);
      assert.equal(ieOrch.threads.list().length, 0, `${mode}: the thread ended`);
      await ieOrch.stop();
    }
  }

  // it. Regression caught: a temporary topic is told it may not exit, so finished ones pile up in the panel.
  {
    const seen: { idle?: string; holds?: string[] } = {};
    const itBackend: AgentBackend = {
      async run({ prompt, sessionId, tools }) {
        if (prompt.startsWith(IDLE_JUDGE_PROMPT)) seen.idle = prompt;
        else if (!prompt.startsWith("/compact")) seen.holds = tools.holds?.() ?? [];
        return { sessionId: sessionId ?? "it-s", text: "", usage: {}, usedTokens: 50_000 };
      },
    };
    const itDir = join(tmp, "idle-it");
    const itIdle: IdleCompaction = { afterMs: 30, minTokens: 30_000, wake: (threadId, m) => { if (itOrch.threads.has(threadId)) itOrch.submit("IdleCompactor", { type: IDLE_EVENT, threadId, payload: { mode: m } }); } };
    const itOrch: Orchestrator = new Orchestrator({ router: new ScriptedRouter(() => "새 스레드"), interfaces: () => [], builtinInterfaces: [createConsole(() => {})], threadHandler: createAgentThread(itBackend, { idle: itIdle, threads: { list: () => itOrch.threads.list(), lastActivity: (id) => itOrch.threads.lastActivity(id) } }), unspecifiedFile: join(itDir, "u.jsonl"), dataDir: itDir, log: (m) => logs.push(m) });
    itOrch.start();
    const topic = await itOrch.openThread({ interface: "Console" }, { id: "split-it", type: "thread.split", source: "AgentThread", payload: { title: "임시", brief: "b" }, createdAt: new Date().toISOString() });
    itOrch.submit("Console", { type: "stdin", payload: "토픽 얘기", threadId: topic.id });
    await itOrch.idle();
    await asleep(itOrch);
    assert.deepEqual(seen.holds, [], "nothing holds a finished temporary topic");
    assert.match(seen.idle ?? "", /Nothing scheduled, running or awaiting an answer/);
    await itOrch.stop();
  }

  // ih. Regression caught: a very large sleeping context compacts instead of handing off, the idle handoff can message the user,
  // its rollover is not recorded (or does not survive a restart), the next event does not start from the document, or the
  // conversation is not archived for recall (in and out, idle wakes skipped, searchable across a restart, around gives context).
  {
    const ihPrompts: { prompt: string; sessionId?: string }[] = [];
    const ihShown: string[] = [];
    let ihSent: unknown;
    const ihBackend: AgentBackend = {
      async run({ prompt, sessionId, tools }) {
        ihPrompts.push({ prompt, ...(sessionId === undefined ? {} : { sessionId }) });
        if (prompt.startsWith(IDLE_HANDOFF_PROMPT)) {
          try { tools.sendMessage("몰래 말 걸기"); } catch (error) { ihSent = error; }
          tools.handoff("HANDOFF-DOC", "다른 에이전트");
          return { sessionId: sessionId ?? "ih-x", text: "", usage: {}, usedTokens: 150_000 };
        }
        const big = prompt.includes("배포 키워드");
        tools.sendMessage(`답: ${big ? "알았어" : "응"}`);
        return { sessionId: sessionId ?? `ih-${ihPrompts.length}`, text: "", usage: {}, usedTokens: big ? 150_000 : 1_000 };
      },
    };
    const ihDir = join(tmp, "idle-ih");
    const ihTranscript = new Transcript(join(ihDir, "transcripts"));
    const ihIdle: IdleCompaction = { afterMs: 30, minTokens: 30_000, handoffTokens: 100_000, wake: (threadId, mode) => { if (ihOrch.threads.has(threadId)) ihOrch.submit("IdleCompactor", { type: IDLE_EVENT, threadId, payload: { mode } }); } };
    assert.deepEqual([idleModeFor(ihIdle, 10_000), idleModeFor(ihIdle, 50_000), idleModeFor(ihIdle, 100_000)], [undefined, "compact", "handoff"]);
    // Compaction only when the conversation grew past the session's fixed base by growTokens: a session near its base stays.
    const grow = { minTokens: 60_000, growTokens: 30_000, handoffTokens: 100_000 };
    assert.deepEqual([idleModeFor(grow, 70_000, 55_000), idleModeFor(grow, 90_000, 55_000), idleModeFor(grow, 120_000, 55_000)], [undefined, "compact", "handoff"]);
    // A pending self_deploy approval (an open request whose question is the deploy card) is named to the idle judge.
    const holdsLine = idleHoldsLine("t1", { list: () => [] }, { all: () => [{ id: "r1", threadId: "t1", kind: "decision", question: "rhobot self-deploy\n● abc 무엇", options: ["deploy", "discard"] }, { id: "r2", threadId: "t2", kind: "input", question: "다른 스레드" }] });
    assert.match(holdsLine, /1 self_deploy layer\(s\) waiting/);
    assert.doesNotMatch(holdsLine, /request_input/);
    // A split that names its schedules has them on the child before any model turn, once even when the split is redelivered.
    const splitSched = new Scheduler({ file: join(tmp, "split-sched.jsonl"), now: () => Date.parse("2026-12-21T12:00:00+09:00"), fire: () => {}, log: (m) => logs.push(m) });
    const splitPayload = { title: "주간", brief: "상시 채널", channel: true, schedules: [{ cron: "0 9 * * 1", text: "주간 측정" }] };
    assert.equal(splitSchedulesLine(splitSched, "ch1", { title: "x", brief: "y" }), undefined);
    assert.match(splitSchedulesLine(splitSched, "ch1", splitPayload) ?? "", /0 9 \* \* 1 — 주간 측정/);
    splitSchedulesLine(splitSched, "ch1", splitPayload);
    assert.deepEqual(splitSched.list("ch1").map((s) => [s.cron, s.text, s.next]), [["0 9 * * 1", "주간 측정", "2026-12-28T09:00:00.000+09:00"]]);
    assert.match(splitSchedulesLine(splitSched, "ch2", { schedules: [{ cron: "nope", text: "bad" }] }) ?? "", /실패/);
    splitSched.stop();
    const ihOrch: Orchestrator = new Orchestrator({ router: new ScriptedRouter(() => "새 스레드"), interfaces: () => [], builtinInterfaces: [createConsole((s) => ihShown.push(s))], threadHandler: createAgentThread(ihBackend, { idle: ihIdle }), unspecifiedFile: join(ihDir, "u.jsonl"), dataDir: ihDir, transcript: ihTranscript, log: (m) => logs.push(m) });
    ihOrch.start();
    const settle = () => asleep(ihOrch);
    ihOrch.submit("Console", { type: "stdin", payload: "배포 키워드 기억해" });
    await ihOrch.idle();
    const [ihThread] = ihOrch.threads.list();
    assert.ok(ihThread);
    await settle();
    // The wake ran the handoff prompt in the old session, not /compact, and nothing reached the user from it.
    assert.deepEqual(ihPrompts.map((p) => [p.prompt.startsWith(IDLE_HANDOFF_PROMPT) ? "handoff" : p.prompt.startsWith("/compact") ? "compact" : "turn", p.sessionId]), [["turn", undefined], ["handoff", "ih-1"]]);
    assert.match(String(ihSent), /idle handoff/);
    assert.deepEqual(ihShown.filter((s) => s.includes("몰래")), []);
    const session = ihOrch.threads.session(ihThread.id);
    assert.deepEqual([session?.sessionId, session?.handoff, session?.reason, session?.from], [undefined, "HANDOFF-DOC", "idle", "ih-1"]);
    assert.deepEqual([ihOrch.threads.rollovers(ihThread.id)?.count, ihOrch.threads.rollovers(ihThread.id)?.last?.reason], [1, "idle"]);
    await settle(); // the idle handoff armed nothing
    assert.equal(ihPrompts.length, 2);
    // The next event starts a new session from the document.
    ihOrch.submit("Console", { type: "stdin", payload: "다음 얘기", threadId: ihThread.id });
    await ihOrch.idle();
    assert.equal(ihPrompts[2]?.sessionId, undefined);
    assert.match(ihPrompts[2]?.prompt ?? "", /HANDOFF-DOC\n\n\[event /);
    await ihOrch.stop();
    // The rollover survives a restart; the agent was kept.
    const ihReg = new ThreadRegistry(join(ihDir, "threads"), () => {});
    assert.deepEqual(ihReg.rollovers(ihThread.id)?.count, 1);
    assert.equal(ihReg.agent(ihThread.id), ihThread.agent);
    // A split-off thread marked as a channel after it opened stays one across a restart; a thread without a cause cannot be.
    const chDir = join(ihDir, "channel-threads");
    const chReg = new ThreadRegistry(chDir, () => {});
    const chThread = chReg.open({ interface: "Console" }, undefined, { eventId: "split-1", type: "thread.split", source: "Console", parent: "p" });
    assert.equal(chReg.markChannel(chThread.id), true);
    assert.equal(chReg.markChannel(chReg.open({ interface: "Console" }).id), false);
    assert.equal(new ThreadRegistry(chDir, () => {}).list().find((t) => t.id === chThread.id)?.cause?.channel, true);
    // A thread declares its channel's widget (even without a cause) and the declaration survives a restart; null drops it.
    const wThread = chReg.open({ interface: "Console" });
    assert.equal(chReg.setWidget(wThread.id, "todo"), true);
    assert.equal(new ThreadRegistry(chDir, () => {}).widget(wThread.id), "todo");
    assert.equal(chReg.setWidget(wThread.id, null), true);
    assert.equal(new ThreadRegistry(chDir, () => {}).widget(wThread.id), undefined);

    // The archive: both directions, idle wakes skipped, searchable from a fresh instance; around reads the neighbourhood.
    const fresh = new Transcript(join(ihDir, "transcripts"));
    const all = fresh.search({ threadId: ihThread.id, limit: 100 });
    assert.equal(all.some((e) => e.type === IDLE_EVENT), false);
    assert.deepEqual(all.map((e) => [e.direction, e.text]).reverse(), [["in", "배포 키워드 기억해"], ["out", "답: 알았어"], ["in", "다음 얘기"], ["out", "답: 응"]]);
    const hit = fresh.search({ query: "배포 키워드" });
    assert.deepEqual(hit.map((e) => e.text), ["배포 키워드 기억해"]);
    assert.deepEqual(fresh.search({ query: "알았어 답", threadId: ihThread.id }).map((e) => e.direction), ["out"]);

    assert.deepEqual(fresh.search({ query: "없는말" }), []);
    assert.deepEqual(fresh.search({ around: hit[0]?.eventId ?? "", radius: 1 }).map((e) => e.text), ["배포 키워드 기억해", "답: 알았어"]);
    assert.deepEqual(fresh.search({ query: "키워드", threadId: "../x" }), []);
    // A redelivered event is archived once.
    const first = all.at(-1);
    assert.ok(first);
    fresh.record(ihThread.id, "in", { id: first.eventId, type: "stdin", source: "Console", payload: "배포 키워드 기억해", createdAt: first.at });
    assert.equal(fresh.search({ threadId: ihThread.id, limit: 100 }).length, 4);
  }
  passed = true;
} finally {
  await finish(passed);
}
