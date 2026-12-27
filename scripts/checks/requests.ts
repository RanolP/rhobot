// Checks: what a thread asks of the user and how the answer comes back. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { createConsole, parseAnswer } from "../../src/interfaces/console.ts";
import { Orchestrator } from "../../src/orchestrator/orchestrator.ts";
import { askPayload, Requests } from "../../src/requests/requests.ts";
import { ScriptedRouter } from "../../src/router/scripted.ts";
import { Scheduler } from "../../src/scheduler/scheduler.ts";
import { createAgentThread, type AgentBackend } from "../../src/threads/agent-thread.ts";
import { finish, logs, tmp } from "../check-light.ts";

let schedClock = Date.parse("2026-12-01T10:00:00+09:00");

let passed = false;
try {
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
  passed = true;
} finally {
  await finish(passed);
}
