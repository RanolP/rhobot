// Checks: the [budget] line and the share of context a session may use. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadSettings } from "../../src/config/settings.ts";
import { bandOf, createBudget } from "../../src/observers/budget.ts";
import { finish, tmp } from "../check-light.ts";

const [cfgDir, defaultsDir] = [join(tmp, "cfg"), join(tmp, "defaults")];
const settingsFile = join(cfgDir, "settings.json");
await mkdir(cfgDir);

let passed = false;
try {
  // as.Regression caught: observer.usageThreshold defaults to something other than 0.7, or an out-of-range value is accepted.
  await writeFile(settingsFile, JSON.stringify({ router: { backend: "claude", model: "haiku" }, prompts: { routing: "prompts/routing-prompt.md", agentThread: "prompts/agent-thread.md" }, observer: { usageThreshold: 1.5 } }));
  await assert.rejects(loadSettings({ configDir: cfgDir, defaultsDir }), (e: Error) => e.message.includes("observer.usageThreshold"));
  await writeFile(settingsFile, JSON.stringify({ router: { backend: "claude", model: "haiku" }, prompts: { routing: "prompts/routing-prompt.md", agentThread: "prompts/agent-thread.md" } }));
  assert.deepEqual((await loadSettings({ configDir: cfgDir, defaultsDir })).observer, { usageThreshold: 0.7 });
  assert.equal(bandOf(49.9), 0);
  assert.equal(bandOf(75), 75);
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
  passed = true;
} finally {
  await finish(passed);
}
