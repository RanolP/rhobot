// Live check: one event through the real Claude Agent SDK backend. Spends the subscription; the token comes from the
// platform secret store (asked once on the TTY; create one with `claude setup-token`).
// Run: node scripts/live-agent-thread.ts "say hello"
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultPaths } from "../src/config/paths.ts";
import { loadSettings } from "../src/config/settings.ts";
import { SECRET_NAMES, keyringStore, secretsFrom, ttyAsk } from "../src/config/secrets.ts";
import { fileURLToPath } from "node:url";
import { checkClaudeToken, claudeAgentSdkBackend } from "../src/threads/claude-backend.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const settings = await loadSettings({ configDir: defaultPaths().configDir, defaultsDir: join(root, "config") });
const oauthToken = await secretsFrom(keyringStore(), ttyAsk()).requireValid(SECRET_NAMES.claudeToken, checkClaudeToken);

const backend = claudeAgentSdkBackend({
  systemPromptFile: settings.prompts.agentThread,
  cwd: await mkdtemp(join(tmpdir(), "rhobot-live-")),
  oauthToken,
});
const run = await backend.run({
  threadId: "live",
  prompt: `[event live-1]\n${process.argv[2] ?? "Reply with one short sentence."}`,
  tools: {
    handoff: (document) => console.log("handoff called:", document),
    exit: () => console.log("exit called"),
    startMessage: () => console.log("start_message called"),
    react: () => console.log("react called"),
    sendSticker: () => console.log("sendSticker called"),
    sendMessage: (text) => console.log("send_message called:", text),
    sendFile: (file) => console.log("send_file called:", JSON.stringify(file)),
    schedule: (spec) => (console.log("schedule called:", JSON.stringify(spec)), { id: "live-schedule" }),
    listSchedules: () => [],
    cancelSchedule: () => false,
    listThreads: () => [],
    requestInput: (question) => (console.log("request_input called:", question), { id: "live-request" }),
    requestDecision: (question, options) => (console.log("request_decision called:", question, options), { id: "live-request" }),
    showUi: (messages) => (console.log("show_ui called:", JSON.stringify(messages)), "shown"),
  },
});
console.log("final text (not sent to the user):", run.text);
console.log("session id:", run.sessionId);
console.log("usage:", JSON.stringify(run.usage));
