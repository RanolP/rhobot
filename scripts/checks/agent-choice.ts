// Checks: which agent a thread runs on, chosen, kept and replaced. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AgentCatalog, BUILTIN_MODEL_NOTES, modelNote } from "../../src/agents/agents.ts";
import type { Event } from "../../src/orchestrator/event.ts";
import { Orchestrator } from "../../src/orchestrator/orchestrator.ts";
import { ScriptedRouter } from "../../src/router/scripted.ts";
import type { ThreadHandler } from "../../src/threads/thread-handler.ts";
import { finish, tmp } from "../check-light.ts";

const agDir = join(tmp, "agents-cfg");
for (const [id, text] of [
  ["jira-triage", "---\ndescription: Jira 정리\nmodel: sonnet\n---\nJira 카드만 다룬다.\n"],
  ["broken", "---\ntools: [nope]\n---\n"], // does not parse
] as const) {
  await mkdir(join(agDir, id), { recursive: true });
  await writeFile(join(agDir, id, "AGENT.md"), text);
}
const catalog = new AgentCatalog({ dir: agDir, defaultAgent: "missing", log: () => {} });

let passed = false;
try {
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
  passed = true;
} finally {
  await finish(passed);
}
