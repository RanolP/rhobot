// Checks: the prompts a running process reads follow the release it was told of. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AgentCatalog } from "../../src/agents/agents.ts";
import { livePrompt, usePrompts } from "../../src/config/prompts.ts";
import { eventGuides } from "../../src/threads/event-guides.ts";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  // Every reader follows the release it was told of; a prompt the user overrides in settings.json stays where it is.
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const next = await mkdtemp(join(tmp, "prompts-next-"));
  await mkdir(join(next, "models"));
  await writeFile(join(next, "agent-thread.md"), "NEXT BASE");
  await writeFile(join(next, "models", "gemini.md"), "NEXT GEMINI");
  await writeFile(join(next, "event-guides.md"), "## backup.failed\nNEXT GUIDE\n");
  const own = join(next, "own.md");
  await writeFile(own, "OWN");
  const catalog = new AgentCatalog({ dir: join(next, "agents") });
  const base = join(root, "config", "agent-thread.md");
  const before = catalog.resolve("gemini-app", base).systemPrompt;
  usePrompts(next);
  try {
    assert.equal(catalog.resolve("gemini-app", base).systemPrompt, "NEXT BASE\n\nNEXT GEMINI\n");
    assert.match(eventGuides({ type: "backup.failed" }, new Set()), /NEXT GUIDE/);
    assert.equal(livePrompt(own), own);
  } finally {
    usePrompts(join(root, "config"));
  }
  assert.equal(catalog.resolve("gemini-app", base).systemPrompt, before);
  passed = true;
} finally {
  await finish(passed);
}
