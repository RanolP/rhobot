// Checks: a thread whose agent, model or prompt changed moves to a new session. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AgentCatalog, PromptStore } from "../../src/agents/agents.ts";
import { createConsole } from "../../src/interfaces/console.ts";
import { Orchestrator } from "../../src/orchestrator/orchestrator.ts";
import { ScriptedRouter } from "../../src/router/scripted.ts";
import { BACKEND, createAgentThread, type AgentBackend } from "../../src/threads/agent-thread.ts";
import { finish, logs, tmp } from "../check-light.ts";

const agDir = join(tmp, "agents-cfg");
await mkdir(join(agDir, "jira-triage"), { recursive: true });
await writeFile(join(agDir, "jira-triage", "AGENT.md"), "---\nmodel: sonnet\ntools: jira, web\n---\nJira 카드만 다룬다.\n");
const catalog = new AgentCatalog({ dir: agDir });
const agBase = join(tmp, "agents-base.md");
await writeFile(agBase, "BASE");

let passed = false;
try {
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
