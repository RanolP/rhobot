// Checks: sessions. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Orchestrator, quotaPool } from "../../src/orchestrator/orchestrator.ts";
import type { Event } from "../../src/orchestrator/event.ts";
import type { ThreadHandler } from "../../src/threads/thread-handler.ts";
import { ScriptedRouter } from "../../src/router/scripted.ts";
import { existsSync, lstatSync } from "node:fs";
import { createConsole } from "../../src/interfaces/console.ts";
import { runEnv, tokenFor } from "../../src/threads/agent-thread.ts";
import { ThreadRegistry } from "../../src/orchestrator/threads.ts";
import { releaseDir, runCommand } from "../../src/supervisor/releases.ts";
import { writeState } from "../../src/supervisor/state.ts";
import { ensureThreadWorktree, forkBeforeWrite, removeThreadWorktree, selfCommit } from "../../src/supervisor/self.ts";
import { toolCatalog } from "../../src/threads/tools.ts";
import { BACKEND, createAgentThread, IDLE_EVENT, IDLE_HANDOFF_PROMPT, IDLE_JUDGE_PROMPT, idleHoldsLine, idleModeFor, REVIEW_PROMPT, type AgentBackend, type AgentTools, type IdleCompaction } from "../../src/threads/agent-thread.ts";
import { Transcript, eventText } from "../../src/memory/transcript.ts";
import { AgentCatalog, BUILTIN_MODEL_NOTES, NEXUS_TASK_PROMPT, NEXUS_TOOLS, PromptStore, isFrontierModel, modelNote, nexusModelId, parseAgent, trialNote } from "../../src/agents/agents.ts";
import { tmp, unspecifiedFile, logs, until, router, finish } from "./fixture.ts";
import { Scheduler } from "../../src/scheduler/scheduler.ts";
import { splitSchedulesLine } from "../../src/threads/agent-thread.ts";

let passed = false;
try {
  // bx. Regression caught: threads share one self worktree (an edit or commit in one shows up in another); node_modules is a
  // private copy from the start, or stays a link after a write under it (the write then lands in the shared release);
  // archiving leaves the worktree or branch behind.
  {
    const dir = await mkdtemp(join(tmp, "bx-"));
    const repo = join(dir, "repo");
    await mkdir(repo);
    const git = (cwd: string, ...args: string[]) => runCommand("git", ["-c", "commit.gpgsign=false", "-c", "user.name=user", "-c", "user.email=user@localhost", ...args], cwd);
    await git(repo, "init", "-q", "-b", "main");
    await writeFile(join(repo, "a.txt"), "one\n");
    await git(repo, "add", "-A");
    await git(repo, "commit", "-q", "-m", "base");
    const good = (await git(repo, "rev-parse", "HEAD")).output.trim();
    // A good release with installed dependencies, which new worktrees link to.
    const shared = join(releaseDir(dir, good), "node_modules");
    await mkdir(join(shared, "dep"), { recursive: true });
    await writeFile(join(shared, "dep", "index.js"), "shared\n");
    writeState(dir, { good });

    const a = await ensureThreadWorktree(runCommand, repo, dir, "ta");
    const b = await ensureThreadWorktree(runCommand, repo, dir, "tb");
    assert.notEqual(a, b);
    assert.equal((await git(a, "rev-parse", "--abbrev-ref", "HEAD")).output.trim(), "rhobot/thread/ta");
    assert.equal((await git(b, "rev-parse", "--abbrev-ref", "HEAD")).output.trim(), "rhobot/thread/tb");
    await writeFile(join(a, "only-a.txt"), "a\n");
    await selfCommit(runCommand, a, dir, "a only");
    assert.equal(existsSync(join(b, "only-a.txt")), false);
    assert.equal((await git(repo, "branch", "--list", "rhobot/thread/tb")).output.includes("rhobot/thread/tb"), true);
    // Asking again returns the same worktree, keeping the agent's commit.
    assert.equal(await ensureThreadWorktree(runCommand, repo, dir, "ta"), a);
    assert.equal(existsSync(join(a, "only-a.txt")), true);
    // The link is not part of the thread's changes.
    assert.equal((await git(a, "status", "--porcelain")).output.trim(), "");

    // node_modules: a link to the release until a write under it, then a private real directory; the shared release is untouched.
    assert.equal(lstatSync(join(a, "node_modules")).isSymbolicLink(), true);
    assert.equal(await readFile(join(a, "node_modules", "dep", "index.js"), "utf8"), "shared\n");
    await forkBeforeWrite(runCommand, a, join(a, "package.json")); // not under node_modules: stays shared
    assert.equal(lstatSync(join(a, "node_modules")).isSymbolicLink(), true);
    await forkBeforeWrite(runCommand, a, join(a, "node_modules", "dep", "index.js"));
    assert.equal(lstatSync(join(a, "node_modules")).isSymbolicLink(), false);
    await writeFile(join(a, "node_modules", "dep", "index.js"), "patched\n");
    assert.equal(await readFile(join(shared, "dep", "index.js"), "utf8"), "shared\n");
    assert.equal(lstatSync(join(b, "node_modules")).isSymbolicLink(), true);

    // A new good release (dependencies added since): a shared link follows it on the next ensure, so self_check's typecheck
    // sees the new dependencies; a forked private directory stays the thread's own.
    await writeFile(join(repo, "b.txt"), "two\n");
    await git(repo, "add", "-A");
    await git(repo, "commit", "-q", "-m", "next");
    const good2 = (await git(repo, "rev-parse", "HEAD")).output.trim();
    const shared2 = join(releaseDir(dir, good2), "node_modules");
    await mkdir(join(shared2, "newdep"), { recursive: true });
    writeState(dir, { good: good2 });
    await ensureThreadWorktree(runCommand, repo, dir, "tb");
    assert.equal(existsSync(join(b, "node_modules", "newdep")), true);
    await ensureThreadWorktree(runCommand, repo, dir, "ta");
    assert.equal(lstatSync(join(a, "node_modules")).isSymbolicLink(), false);
    assert.equal(await readFile(join(a, "node_modules", "dep", "index.js"), "utf8"), "patched\n");
    // The fork outlives its reason once the thread's package.json matches good's again (the dependency change shipped):
    // that private copy is an old install, missing what good added, so it goes back to the shared link.
    await writeFile(join(a, "package.json"), '{"deps":"mine"}\n');
    await writeFile(join(releaseDir(dir, good2), "package.json"), '{"deps":"good"}\n');
    await ensureThreadWorktree(runCommand, repo, dir, "ta");
    assert.equal(lstatSync(join(a, "node_modules")).isSymbolicLink(), false);
    await writeFile(join(a, "package.json"), '{"deps":"good"}\n');
    await ensureThreadWorktree(runCommand, repo, dir, "ta");
    assert.equal(lstatSync(join(a, "node_modules")).isSymbolicLink(), true);
    assert.equal(existsSync(join(a, "node_modules", "newdep")), true);

    // Archive removes the worktree and the branch, and leaves the shared release alone.
    await removeThreadWorktree(runCommand, repo, dir, "tb");
    assert.equal(existsSync(b), false);
    assert.equal((await git(repo, "branch", "--list", "rhobot/thread/tb")).output.trim(), "");
    assert.equal(await readFile(join(shared, "dep", "index.js"), "utf8"), "shared\n");
    assert.equal(existsSync(a), true);
  }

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
    await new Promise((r) => setTimeout(r, 30));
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
    await new Promise((r) => setTimeout(r, 30));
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
    await new Promise((r) => setTimeout(r, 30));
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
    const settle = async () => { await new Promise((r) => setTimeout(r, 30)); await brOrch.idle(); };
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
    const settle = async () => { await new Promise((r) => setTimeout(r, 80)); await icOrch.idle(); };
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
    icOrch.submit("Console", { type: "stdin", payload: "again2", threadId: icThread.id });
    await icOrch.idle();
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
      await new Promise((r) => setTimeout(r, 80));
      await ieOrch.idle();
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
    await new Promise((r) => setTimeout(r, 80));
    await itOrch.idle();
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
    const settle = async () => { await new Promise((r) => setTimeout(r, 80)); await ihOrch.idle(); };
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

    // Regression caught: latency only timed the first reply (often an acknowledgement), so how long a task took to finish was not recorded.
    const lat = new Transcript(join(tmp, "latency-transcripts"));
    const at = (s: number) => new Date(Date.UTC(2030, 0, 1, 0, 0, s)).toISOString();
    const ev = (id: string, type: string, s: number) => ({ id, type, source: "t", payload: { text: id }, createdAt: at(s) }) as unknown as Event;
    lat.record("lt", "in", ev("u1", "telegram.message", 0));
    lat.record("lt", "out", ev("a1", "message", 10)); // acknowledgement
    lat.record("lt", "out", ev("a2", "message", 100)); // the result
    lat.record("lt", "in", ev("u2", "telegram.message", 200));
    lat.record("lt", "out", ev("a3", "message", 230));
    const latency = lat.latency(at(0)) as { replySec: { n: number; max?: number }; doneSec: { n: number; max?: number; p50?: number } };
    assert.deepEqual([latency.replySec.n, latency.replySec.max], [2, 30]);
    assert.deepEqual([latency.doneSec.n, latency.doneSec.max], [2, 100]);
    // Regression caught: Slack messages were not user messages to latency, so the Slack bot's speed was never measured.
    lat.record("ls", "in", ev("s1", "slack.message", 300));
    lat.record("ls", "out", ev("s2", "message", 305));
    const bySlack = (lat.latency(at(0)) as { byChannel: Record<string, { replySec: { n: number; max?: number } }> }).byChannel;
    assert.deepEqual([bySlack["slack"]?.replySec.n, bySlack["slack"]?.replySec.max, bySlack["telegram"]?.replySec.n], [1, 5, 2]);
    // Regression caught: a file answer was not a reply and a progress draft was, so the slowest list named answers that were not slow.
    const kinds = new Transcript(join(tmp, "latency-kinds"));
    kinds.record("file", "in", ev("f1", "telegram.message", 0));
    kinds.record("file", "out", ev("f2", "file", 45));
    kinds.record("file", "out", ev("f3", "message", 6000));
    kinds.record("draft", "in", ev("p1", "telegram.message", 0));
    kinds.record("draft", "out", { ...ev("p2", "message", 3), payload: { text: "⏳", progress: {} } } as unknown as Event);
    kinds.record("draft", "out", ev("p3", "message", 20));
    const byKind = kinds.latency(at(0)) as { slowest: { threadId: string; replySec: number }[] };
    assert.deepEqual(byKind.slowest.map((s) => [s.threadId, s.replySec]), [["file", 45], ["draft", 20]]);
    assert.deepEqual(fresh.search({ query: "없는말" }), []);
    assert.deepEqual(fresh.search({ around: hit[0]?.eventId ?? "", radius: 1 }).map((e) => e.text), ["배포 키워드 기억해", "답: 알았어"]);
    assert.deepEqual(fresh.search({ query: "키워드", threadId: "../x" }), []);
    // Regression caught: bounds were compared as letters, so a +09:00 bound was off by nine hours without an error.
    const tz = new Transcript(join(tmp, "tz-transcripts"));
    tz.record("tz", "in", { id: "z1", type: "stdin", source: "t", payload: "자정", createdAt: "2026-01-01T00:00:00.000Z" } as unknown as Event);
    const within = (bounds: { since?: string; until?: string }) => tz.search({ threadId: "tz", ...bounds }).length;
    assert.deepEqual([within({ since: "2026-01-01T08:59:00+09:00" }), within({ since: "2026-01-01T09:01:00+09:00" })], [1, 0]);
    assert.deepEqual([within({ until: "2026-01-01T09:01:00+09:00" }), within({ until: "2026-01-01T08:59:00+09:00" })], [1, 0]);
    assert.throws(() => within({ since: "어제" }), /ISO times/);
    // Regression caught: a long background result was cut at 4000 characters when archived, so a handoff lost the rest of it.
    const long = `${"가".repeat(10_000)}끝`;
    for (const id of ["l1", "l2"]) tz.record("long", "in", { id, type: "task.done", source: "t", payload: { text: long }, createdAt: "2026-01-01T00:00:00.000Z" } as unknown as Event);
    assert.deepEqual(tz.search({ around: "l1", radius: 1 }).map((e) => e.text.length), [long.length, 4001]);
    // A redelivered event is archived once.
    const first = all.at(-1);
    assert.ok(first);
    fresh.record(ihThread.id, "in", { id: first.eventId, type: "stdin", source: "Console", payload: "배포 키워드 기억해", createdAt: first.at });
    assert.equal(fresh.search({ threadId: ihThread.id, limit: 100 }).length, 4);
    // eventText: Telegram stickers, files and replies, batches, and plain JSON.
    assert.equal(eventText({ type: "telegram.message", payload: { text: "", sticker: { emoji: "👍" } } }), "[스티커 👍]");
    assert.equal(eventText({ type: "telegram.message", payload: { text: "이거", file: { fileName: "a.png" }, replyTo: { text: "원래 말" } } }), "(답장 대상: 원래 말) [파일 a.png] 이거");
    assert.equal(eventText({ type: "batch", payload: { events: [{ type: "a", payload: { text: "x" } }, { type: "b", payload: { n: 1 } }] } }), "[a] x\n[b] {\"n\":1}");
    // recall is offered with a thread and searches that thread unless all_threads.
    const recall = toolCatalog({ tools: {} as AgentTools, deps: { transcript: fresh }, threadId: "zz" }).find((t) => t.name === "recall");
    assert.ok(recall);
    assert.deepEqual(await recall.run({ query: "배포" }), []);
    assert.equal((await recall.run({ query: "배포", all_threads: true }) as unknown[]).length, 1);
  }

  // ag-acct. Regression caught: an agent on another Claude account is offered before its token exists, a thread already on it
  // falls back to the default account when the token goes, a missing token silently runs on the default token, or the
  // accounts share one quota pool.
  {
    let ready = false;
    const acct = new AgentCatalog({ dir: join(tmp, "agents-acct-none"), accountReady: (a) => a === "work" && ready });
    assert.equal(acct.list().some((a) => a.id === "work"), false, "work agent hidden without a token");
    assert.equal(acct.get("work")?.account, "work", "a thread on work still resolves to it");
    ready = true;
    assert.equal(acct.list().some((a) => a.id === "work"), true, "work agent offered once the token is stored");
    assert.equal(parseAgent("w2", "---\naccount: work\n---\n").account, "work");
    assert.throws(() => parseAgent("w3", "---\naccount: ../x\n---\n"));
    assert.equal(tokenFor({ oauthToken: "me" }, undefined), "me");
    assert.equal(tokenFor({ oauthToken: "me", accountToken: (a) => (a === "work" ? "corp" : undefined) }, "work"), "corp");
    assert.throws(() => tokenFor({ oauthToken: "me", accountToken: () => undefined }, "work"), /no token/);
    assert.notEqual(quotaPool("opus", "work"), quotaPool("opus"));
  }

  // ag-nexus. Regression caught: the Nexus agent is offered before the Fireworks key exists, its run goes to Anthropic (no
  // base URL or key header) or sends "nexus" as the model id, a missing key silently runs the turn on Claude, or a Claude
  // model picks up the Nexus environment.
  {
    let key: string | undefined;
    const cat = new AgentCatalog({ dir: join(tmp, "agents-nexus-none"), nexusReady: () => key !== undefined });
    assert.equal(cat.list().some((a) => a.id === "nexus"), false, "nexus hidden without a key");
    key = "fw_test";
    assert.equal(cat.list().some((a) => a.id === "nexus"), true, "nexus offered once the key is stored");
    assert.equal(isFrontierModel("nexus"), false, "nexus never faces the user");
    assert.deepEqual(cat.get("nexus")?.tools, ["web"], "nexus cannot open mail, Jira, GitHub, the hub or rhobot's source");
    assert.equal(nexusModelId("nexus"), "auto");
    assert.equal(nexusModelId("nexus-kimi-k3"), "kimi-k3");
    const env = runEnv({ CLAUDE_CODE_OAUTH_TOKEN: "me" }, "nexus", () => " fw_test\n");
    assert.equal(env.ANTHROPIC_BASE_URL, "https://api.fireworks.ai/inference");
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, "fw_test");
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined, "the Claude login never leaves for Fireworks");
    assert.deepEqual([...NEXUS_TOOLS].filter((t) => /recall|memory|agenda|schedule|mcp|delegate/.test(t)), [], "no private reader on Nexus");
    assert.throws(() => runEnv({}, "nexus", () => undefined), /no key/);
    assert.equal(runEnv({ A: "1" }, "opus", () => "fw_test").ANTHROPIC_BASE_URL, undefined);
    assert.equal(quotaPool("nexus"), "nexus");
    // Regression caught: an agent on trial waits to be picked and is never used, or its trial goes on after the plan or the key is gone.
    const during = Date.parse("2026-12-28T12:00+09:00");
    const trials = cat.trials(during);
    assert.deepEqual(trials.map((t) => t.id), ["nexus"]);
    assert.match(trialNote({ type: "batch", payload: { events: [{ type: "rss.item" }] } }, trials), /시험 기간: nexus.*delegate_task\(nexus: true\)/s);
    assert.equal(trialNote({ type: "deploy.succeeded" }, trials), "");
    assert.deepEqual(cat.trials(Date.parse("2026-12-29T09:00+09:00")), [], "over at its date");
    key = undefined;
    assert.deepEqual(cat.trials(during), [], "over without the key");
    assert.deepEqual(parseAgent("t1", "---\nmodel: x\ntrial_until: 2027-01-05T00:00+09:00\ntrial_task: do it\n---\n").trial, { until: "2027-01-05T00:00+09:00", task: "do it" });
    assert.throws(() => parseAgent("t2", "---\nmodel: x\ntrial_until: 2027-01-05T00:00+09:00\n---\n"), /go together/);
    assert.throws(() => parseAgent("t3", "---\nmodel: x\ntrial_until: 2027-01-05\ntrial_task: do it\n---\n"), /offset/);
  }

  // ag-a. Regression caught: an agent folder is not read (or a built-in override loses its model), a broken folder hides the others
  // or is reported on every read, a missing default is used as is, or the agent prompt is not added after the base prompt.
  const agDir = join(tmp, "agents-cfg");
  const agLogs: string[] = [];
  const catalog = new AgentCatalog({ dir: agDir, defaultAgent: "missing", log: (m) => agLogs.push(m) });
  const agBase = join(tmp, "agents-base.md");
  {
    await mkdir(join(agDir, "jira-triage"), { recursive: true });
    await writeFile(join(agDir, "jira-triage", "AGENT.md"), "---\nname: ignored\ndescription: Jira 정리  # comment\nmodel: sonnet\ntools: jira, web\n---\nJira 카드만 다룬다.\n");
    await mkdir(join(agDir, "haiku"), { recursive: true });
    await writeFile(join(agDir, "haiku", "AGENT.md"), "---\ndescription: \"짧은 일\"\ntools:\n  - hub\n---\n");
    await mkdir(join(agDir, "broken"), { recursive: true });
    await writeFile(join(agDir, "broken", "AGENT.md"), "---\ntools: [nope]\n---\n");
    await writeFile(agBase, "BASE");
    // Regression caught: OpenAI (Codex) built-ins stay offered after the subscription they run on is cancelled, so the router
    // picks them and the turn fails (astra was refused, sol ended scheduled runs with no output).
    assert.deepEqual(catalog.list().map((a) => a.id).sort(), ["gemini-app", "gemini-hydrogen", "haiku", "jira-triage", "opus", "sonnet"]);
    assert.equal(catalog.default, "opus");
    assert.deepEqual(catalog.get("jira-triage"), { id: "jira-triage", model: "sonnet", description: "Jira 정리", prompt: "Jira 카드만 다룬다.", tools: ["jira", "web"], builtin: false });
    assert.deepEqual([catalog.get("haiku")?.model, catalog.get("haiku")?.tools, catalog.get("haiku")?.description], ["haiku", ["hub"], "짧은 일"]);
    catalog.list();
    assert.equal(agLogs.length, 1);
    assert.match(agLogs[0] ?? "", /broken.*unknown tool group "nope"/);
    assert.equal(catalog.resolve("opus", agBase).systemPrompt, "BASE");
    assert.match(catalog.resolve("jira-triage", agBase).systemPrompt, /^BASE\n\n# Agent: jira-triage\n\nJira 카드만 다룬다\.\n$/);
    // Regression caught: every model gets the same prompt, so Gemini's own rules never reach it, or they leak into Claude's.
    for (const id of ["gemini-app", "gemini-hydrogen"]) assert.match(catalog.resolve(id, agBase).systemPrompt, /^BASE\n\n# 모델 지침: Gemini\n/);
    assert.doesNotMatch(catalog.resolve("sonnet", agBase).systemPrompt, /Gemini/);
    assert.equal(catalog.resolve("gone", agBase).id, "opus");
    assert.throws(() => parseAgent("x", "---\nmodel: inherit\n---\n"), /model/);
  }

  // ag-b. Regression caught: a new thread's agent is not asked of the router (or a made-up answer is kept), a given agent is
  // overridden or an unknown one accepted, the agent (and the user's switch) is lost on restart, or the panel log omits it.
  {
    const agoDir = join(tmp, "agents-orch");
    const agoLogs: string[] = [];
    const agoRouter = new ScriptedRouter(({ state }) => {
      if (state.type !== "agent.choose") return "새 스레드";
      const p = state.payload as { event?: Event; need?: string };
      if (p.need !== undefined) return p.need === "가벼운 일" ? "haiku" : "made-up";
      // A frontier pick that is not the default: the split must still open on the default (it went to a Codex frontier model
      // that ended its first turn without a tool call).
      if (p.event?.payload === "split") return "gemini-app";
      return p.event?.payload === "jira" ? "jira-triage" : "made-up";
    });
    const quiet: ThreadHandler = { name: "threads", receive() {} };
    const mkAgo = () => new Orchestrator({ router: agoRouter, interfaces: () => [], threadHandler: quiet, unspecifiedFile: join(agoDir, "u.jsonl"), dataDir: agoDir, agents: catalog, log: (m) => agoLogs.push(m) });
    const ago = mkAgo();
    ago.start();
    ago.submit("check", { type: "x", payload: "jira" });
    await ago.idle();
    ago.submit("check", { type: "x", payload: "other" });
    await ago.idle();
    assert.deepEqual(ago.threads.list().map((t) => [t.agent, t.auto]), [["jira-triage", true], ["opus", true]]);
    assert.ok(agoLogs.some((m) => m.includes(`unknown agent "made-up"`)));
    // Regression caught: a thread split off the user's conversation (split_thread) opens on a small model the router picked,
    // which read the brief and ended its first turn doing nothing (no schedule, no tool, no message).
    const agSplit = new Orchestrator({ router: agoRouter, interfaces: () => [], threadHandler: quiet, unspecifiedFile: join(agoDir, "split", "u.jsonl"), dataDir: join(agoDir, "split"), agents: catalog, log: () => {} });
    const splitOpened = await agSplit.openThread({ interface: "Console" }, { id: "split-check", type: "thread.split", source: "AgentThread", payload: "split", createdAt: new Date().toISOString() });
    assert.equal(splitOpened.agent, "opus", "a split-off thread runs on the default agent, not the router's pick");
    // Regression caught: the router sees only a model name, not what the model is good at (a custom agent must get its model's note too).
    const chooseCriteria = agoRouter.requests.find((r) => r.state.type === "agent.choose")?.criteria ?? {};
    assert.equal(chooseCriteria["jira-triage"], `Jira 정리 [모델 sonnet: ${BUILTIN_MODEL_NOTES["sonnet"]}]`);
    assert.match(chooseCriteria["opus"] ?? "", /^범용 정의.*\[모델 opus: .*여러 단계/);
    assert.equal(modelNote("claude-haiku-5"), BUILTIN_MODEL_NOTES["haiku"]);
    assert.equal(modelNote("gpt-x"), undefined);
    const noted = new AgentCatalog({ dir: agDir, models: { sonnet: "덮어쓴 설명", "opus[1m]": "1M 컨텍스트" } });
    assert.deepEqual([noted.modelNote("sonnet"), noted.modelNote("opus[1m]"), noted.modelNote("opus")], ["덮어쓴 설명", "1M 컨텍스트", BUILTIN_MODEL_NOTES["opus"]]);
    // Regression caught: a handoff asking for another kind of agent does not reach the router with the need and the brief,
    // a made-up answer replaces the agent (it must keep the current one), or the router's pick is lost on restart.
    const [jiraThread, otherThread] = ago.threads.list();
    assert.equal(await ago.reassignAgent(otherThread?.id as string, "가벼운 일", "BRIEF"), "haiku");
    assert.deepEqual(agoRouter.requests.at(-1)?.state.payload, { default: "opus", current: "opus", need: "가벼운 일", brief: "BRIEF" });
    assert.equal(await ago.reassignAgent(jiraThread?.id as string, "모르는 일", "B"), "jira-triage");
    await assert.rejects(ago.reassignAgent("nope", "x", "y"), /no open thread/);
    const before = ago.threads.list().map((t) => [t.id, t.agent, t.auto]);
    await ago.stop();
    const ago2 = mkAgo();
    // The registry loads files in name order (random ids), so compare by id.
    assert.deepEqual(before.map(([id]) => [id, ago2.threads.agent(id as string), ago2.threads.list().find((t) => t.id === id)?.auto]), before);
    assert.deepEqual(before.map(([, agent, auto]) => [agent, auto]), [["jira-triage", true], ["haiku", true]]);
    assert.deepEqual([ago2.threadLog(otherThread?.id as string)?.agent, ago2.threadLog(otherThread?.id as string)?.auto], ["haiku", true]);
    // A thread journaled before agents exists with the default agent.
    await writeFile(join(agoDir, "threads", "legacy01.jsonl"), JSON.stringify({ kind: "opened", createdAt: "2026-01-01T00:00:00.000Z", origin: { interface: "Console" } }) + "\n");
    assert.equal(mkAgo().threads.agent("legacy01"), "opus");
    // Regression caught: an agent is taken out of the catalog but the open and archived threads on it keep its name, so the
    // panel shows a model that no longer exists (they already run on the default).
    const onGone = JSON.stringify({ kind: "opened", createdAt: "2026-01-01T00:00:00.000Z", origin: { interface: "Console" }, agent: "astra", auto: true }) + "\n";
    await writeFile(join(agoDir, "threads", "gone01.jsonl"), onGone);
    await mkdir(join(agoDir, "archive", "threads"), { recursive: true });
    await writeFile(join(agoDir, "archive", "threads", "gone02.jsonl"), onGone);
    // An AGENT.md that does not parse right now (a typo) is not gone: its thread keeps the name and gets the agent back once fixed.
    await writeFile(join(agoDir, "threads", "typo01.jsonl"), onGone.replace("astra", "broken"));
    const agoGone = mkAgo();
    assert.equal(agoGone.threads.agent("typo01"), "broken");
    assert.equal(agoGone.reviveThread("gone02"), true);
    assert.deepEqual([agoGone.threads.agent("gone01"), agoGone.threads.agent("gone02"), agoGone.threads.agent(jiraThread?.id as string)], ["opus", "opus", "jira-triage"]);
    // Regression caught: a model the provider refused is forgotten on restart (kept only in memory), so after a deploy the
    // router offers it again and every new thread on it fails once before moving.
    assert.equal(ago2.agentLimited(jiraThread?.id as string, Date.now() + 3_600_000, "model"), "opus");
    const ago3 = mkAgo();
    await ago3.reassignAgent(otherThread?.id as string, "가벼운 일", "B");
    const offered = Object.keys(agoRouter.requests.at(-1)?.criteria ?? {});
    assert.ok(offered.includes("opus") && !offered.includes("jira-triage") && !offered.includes("sonnet"), `refused model offered after restart: ${offered.join(",")}`);
    // Regression caught: a pool whose limit the user lifted early stays marked exhausted until the old reset, restart included.
    ago3.agentLimited(otherThread?.id as string, Date.now() + 3_600_000);
    const poolsKept = async () => Object.keys((JSON.parse(await readFile(join(agoDir, "agent-limits.json"), "utf8")) as { pools: object }).pools);
    assert.deepEqual(await poolsKept(), ["claude"]);
    ago3.poolLifted("claude");
    assert.deepEqual(await poolsKept(), []);
  }

  // ag-c. Regression caught: a session's model, tools or prompt change midway (an agent switch or a prompt edit must hand the old
  // session off under its own settings first), the forced handoff talks to the user, the new session misses the document,
  // or a session recorded before agents is handed off instead of adopting the current settings.
  {
    const runs: { prompt: string; sessionId?: string; model?: string; tools?: readonly string[]; system?: string }[] = [];
    let next = 0;
    const handoffRefusals: string[] = [];
    const agBackend: AgentBackend = {
      async run({ prompt, sessionId, tools, agent }) {
        runs.push({ prompt, ...(sessionId === undefined ? {} : { sessionId }), ...(agent === undefined ? {} : { model: agent.model, system: agent.systemPrompt, ...(agent.tools === undefined ? {} : { tools: agent.tools }) }) });
        if (prompt.startsWith("[agent change]")) tools.handoff(`DOC of ${sessionId}`);
        // A user's message with no reply yet (only a reaction) sends the first handoff back; after a reply it goes through.
        if (prompt.includes("go-light")) {
          await tools.react(1, "👌");
          try {
            tools.handoff("LIGHT DOC", "가벼운 일");
          } catch (error) {
            handoffRefusals.push((error as Error).name);
            await tools.sendMessage("진행 상황");
            tools.handoff("LIGHT DOC", "가벼운 일");
          }
        }
        return { sessionId: sessionId ?? `ag-s${++next}`, text: "", usage: {} };
      },
    };
    const agcDir = join(tmp, "agents-thread");
    const prompts = new PromptStore(join(agcDir, "prompts"));
    const agc = new Orchestrator({ router: new ScriptedRouter(({ state }) => (state.type === "agent.choose" && (state.payload as { need?: string }).need === "가벼운 일" ? "haiku" : "Null")), interfaces: () => [], builtinInterfaces: [createConsole(() => {})], threadHandler: createAgentThread(agBackend, { agents: { resolve: (id) => catalog.resolve(id, agBase), prompts } }), unspecifiedFile: join(agcDir, "u.jsonl"), dataDir: agcDir, agents: catalog, log: (m) => logs.push(m) });
    agc.start();
    const t = agc.threads.open({ interface: "Console" }, { agent: "jira-triage" });
    const say = async (text: string) => { agc.submit("check", { type: "stdin", payload: text, threadId: t.id }); await agc.idle(); };
    await say("one");
    await say("two");
    assert.deepEqual(runs.map((r) => [r.sessionId, r.model, r.tools]), [[undefined, "sonnet", ["jira", "web"]], ["ag-s1", "sonnet", ["jira", "web"]]]);
    assert.deepEqual(agc.threads.session(t.id)?.agent?.id, "jira-triage");
    // Switch: the old session hands off as sonnet with its old prompt, then the event runs as opus in a new session from the document.
    agc.threads.setAgent(t.id, "opus");
    await say("three");
    const [handoffRun, freshRun] = runs.slice(2);
    assert.deepEqual([handoffRun?.sessionId, handoffRun?.model, handoffRun?.system?.includes("Jira 카드만")], ["ag-s1", "sonnet", true]);
    assert.ok(handoffRun?.prompt.includes("agent jira-triage → opus") && handoffRun.prompt.includes("model sonnet → opus"));
    assert.deepEqual([freshRun?.sessionId, freshRun?.model, freshRun?.system, freshRun?.tools], [undefined, "opus", "BASE", undefined]);
    assert.ok(freshRun?.prompt.includes("DOC of ag-s1\n\n") && freshRun.prompt.includes("three"));
    assert.equal(runs.length, 4);
    // A base prompt edit changes the settings too: one more forced handoff, then the new prompt.
    await writeFile(agBase, "BASE v2");
    await say("four");
    assert.deepEqual(runs.slice(4).map((r) => [r.prompt.startsWith("[agent change]"), r.sessionId, r.system]), [[true, "ag-s2", "BASE"], [false, undefined, "BASE v2"]]);
    // Unchanged settings resume the session without a handoff.
    await say("five");
    assert.deepEqual([runs.length, runs.at(-1)?.sessionId], [7, "ag-s3"]);
    // A pre-agent session adopts the current settings: no handoff, same session, snapshot recorded.
    agc.threads.recordSession(t.id, { backend: BACKEND, sessionId: "legacy-s" });
    await say("six");
    assert.deepEqual([runs.length, runs.at(-1)?.sessionId, runs.at(-1)?.model], [8, "legacy-s", "opus"]);
    assert.equal(agc.threads.session(t.id)?.agent?.model, "opus");
    // Regression caught: a handoff with agent_description does not let the router pick the next agent, or the next session
    // resumes the old one (or carries its context) instead of starting fresh from the document alone.
    await say("go-light");
    assert.deepEqual(handoffRefusals, ["HandoffRefused"]);
    assert.deepEqual([agc.threads.agent(t.id), agc.threads.list().find((x) => x.id === t.id)?.auto, { ...agc.threads.session(t.id), at: "" }], ["haiku", true, { backend: BACKEND, handoff: "LIGHT DOC", reason: "agent", from: "legacy-s", at: "" }]);
    await say("seven");
    assert.deepEqual([runs.length, runs.at(-1)?.sessionId, runs.at(-1)?.model, runs.at(-1)?.prompt.includes("LIGHT DOC\n\n")], [10, undefined, "haiku", true]);
    await agc.stop();
    await writeFile(agBase, "BASE");
  }

  passed = true;
} finally {
  await finish(passed);
}
