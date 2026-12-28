// Checks: the agent definitions, and the account and environment a run of each gets. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { trialNote } from "../../src/agents/agent-facts.ts";
import { AgentCatalog, parseAgent } from "../../src/agents/agents.ts";
import { quotaPool } from "../../src/orchestrator/orchestrator.ts";
import { tokenFor } from "../../src/threads/run-env.ts";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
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

  // ag-trial. Regression caught: an agent on trial waits to be picked and is never used, or its trial goes on after its date
  // or without its account.
  {
    const dir = join(tmp, "agents-trial");
    await mkdir(join(dir, "tried"), { recursive: true });
    await writeFile(join(dir, "tried", "AGENT.md"), "---\nmodel: x\naccount: lab\ntrial_until: 2027-01-05T00:00+09:00\ntrial_task: give it the feeds\n---\n");
    let ready = true;
    const cat = new AgentCatalog({ dir, accountReady: () => ready });
    const during = Date.parse("2027-01-04T12:00+09:00");
    const trials = cat.trials(during);
    assert.deepEqual(trials.map((t) => t.id), ["tried"]);
    assert.match(trialNote({ type: "batch", payload: { events: [{ type: "rss.item" }] } }, trials), /시험 기간: tried.*give it the feeds/s);
    assert.equal(trialNote({ type: "deploy.succeeded" }, trials), "");
    assert.deepEqual(cat.trials(Date.parse("2027-01-05T00:01+09:00")), [], "over at its date");
    ready = false;
    assert.deepEqual(cat.trials(during), [], "over without its account");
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
  passed = true;
} finally {
  await finish(passed);
}
