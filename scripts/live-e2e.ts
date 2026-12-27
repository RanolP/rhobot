// Live end-to-end: one input line through the real router (settings.router.backend: claude by default, or jev), AgentThread (Claude Agent SDK) and Console, then exit.
// Uses the real keychain secrets and spends the subscription; the data directory is a temp folder.
// Run: node scripts/live-e2e.ts "say hello"
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Orchestrator } from "../src/orchestrator/orchestrator.ts";
import { createAgentThread } from "../src/threads/agent-thread.ts";
import { checkClaudeToken, claudeAgentSdkBackend } from "../src/threads/claude-backend.ts";
import { createConsole } from "../src/interfaces/console.ts";
import { ClaudeRouter } from "../src/router/claude.ts";
import { JevRouter } from "../src/router/jev.ts";
import { defaultPaths } from "../src/config/paths.ts";
import { loadSettings } from "../src/config/settings.ts";
import { SECRET_NAMES, keyringStore, secretsFrom, ttyAsk } from "../src/config/secrets.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const settings = await loadSettings({ configDir: defaultPaths().configDir, defaultsDir: join(root, "config") });
const secrets = secretsFrom(keyringStore(), ttyAsk());
const oauthToken = await secrets.requireValid(SECRET_NAMES.claudeToken, checkClaudeToken);
const router =
  settings.router.backend === "jev"
    ? await JevRouter.fromSettings({ settings: settings.router, promptFile: settings.prompts.routing, secrets })
    : new ClaudeRouter({ model: settings.router.model, instructions: await readFile(settings.prompts.routing, "utf8"), oauthToken });

const dataDir = await mkdtemp(join(tmpdir(), "rhobot-e2e-"));
const orchestrator = new Orchestrator({
  router,
  interfaces: () => [],
  builtinInterfaces: [createConsole()],
  threadHandler: createAgentThread(claudeAgentSdkBackend({ systemPromptFile: settings.prompts.agentThread, cwd: join(dataDir, "agent-cwd"), oauthToken })),
  unspecifiedFile: join(dataDir, "unspecified.jsonl"),
  dataDir,
});
orchestrator.start();
orchestrator.submit("Console", { type: "stdin", payload: process.argv[2] ?? "Reply with one short sentence." });
await orchestrator.idle();
await orchestrator.stop();

console.log("--- routing (from the event journal) ---");
const eventsDir = join(dataDir, "events");
for (const name of (await readdir(eventsDir)).sort()) {
  for (const line of (await readFile(join(eventsDir, name), "utf8")).split("\n").filter(Boolean)) {
    const record = JSON.parse(line) as { kind: string; event?: { id: string; type: string; source: string; threadId?: string }; id?: string; destination?: string };
    if (record.kind === "event" && record.event) console.log(`event ${record.event.id} type=${record.event.type} source=${record.event.source} thread=${record.event.threadId ?? "-"}`);
    else if (record.kind === "routed") console.log(`  routed ${record.id} -> ${record.destination}`);
  }
}
console.log(`data dir: ${dataDir}`);
