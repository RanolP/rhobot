// Checks: paths and settings. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolvePaths } from "../../src/config/paths.ts";
import { addMcpServer, loadSettings, readMcpServers } from "../../src/config/settings.ts";
import { finish, tmp } from "../check-light.ts";

const cfgDir = join(tmp, "cfg");
const defaultsDir = join(tmp, "defaults");
const settingsFile = join(cfgDir, "settings.json");

let passed = false;
try {
  await mkdir(cfgDir);
  // u. Regression caught: config or data lands in the wrong platform directory (or ignores XDG overrides).
  const home = "/home/u";
  assert.deepEqual(resolvePaths({ platform: "darwin", home: "/Users/u", env: {} }), {
    configDir: "/Users/u/Library/Application Support/rhobot",
    dataDir: "/Users/u/Library/Application Support/rhobot",
  });
  assert.deepEqual(resolvePaths({ platform: "linux", home, env: {} }), { configDir: "/home/u/.config/rhobot", dataDir: "/home/u/.local/share/rhobot" });
  assert.deepEqual(resolvePaths({ platform: "linux", home, env: { XDG_CONFIG_HOME: "/x/c", XDG_DATA_HOME: "/x/d" } }), { configDir: "/x/c/rhobot", dataDir: "/x/d/rhobot" });
  assert.deepEqual(resolvePaths({ platform: "win32", home: "/h", env: { APPDATA: "/ad" } }), { configDir: "/ad/rhobot", dataDir: "/ad/rhobot" });

  // An API-key MCP server: mcp_server_add's bearer_secret lands as an Authorization header read from the keychain with
  // its "Bearer " prefix, and a malformed secret value is still refused.
  {
    const dir = join(tmp, "mcp-add");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "settings.json"), "{}\n");
    await addMcpServer(dir, "k", { url: "https://example.com/mcp", headers: { Authorization: { secret: "k-key", prefix: "Bearer " } } });
    assert.deepEqual((await readMcpServers(dir))["k"], { url: "https://example.com/mcp", headers: { Authorization: { secret: "k-key", prefix: "Bearer " } } });
    await writeFile(join(dir, "settings.json"), JSON.stringify({ mcpServers: { k: { url: "https://example.com/mcp", headers: { A: { secret: "s", extra: 1 } } } } }));
    await assert.rejects(readMcpServers(dir), /must be a string or/);
  }

  // v. Regression caught: first run does not create settings, or a later run overwrites the user's edits; prompts must come from the repo (defaultsDir), never from a copy that goes stale.
  await mkdir(defaultsDir, { recursive: true });
  await writeFile(join(defaultsDir, "routing-prompt.md"), "R0");
  await writeFile(join(defaultsDir, "agent-thread.md"), "A0");
  const first = await loadSettings({ configDir: cfgDir, defaultsDir });
  assert.deepEqual(first.router, { backend: "claude", baseUrl: "https://api.typesafe.ai", model: "haiku", agentModel: "opus" });
  assert.equal(first.prompts.routing, join(defaultsDir, "routing-prompt.md"));
  assert.equal(first.prompts.agentThread, join(defaultsDir, "agent-thread.md"));
  assert.ok(!("prompts" in (JSON.parse(await readFile(settingsFile, "utf8")) as object))); // not written for new settings
  assert.deepEqual(await readdir(cfgDir), ["settings.json"]); // and nothing copied next to it
  await writeFile(join(defaultsDir, "routing-prompt.md"), "R1"); // a product update reaches the next read
  assert.equal(await readFile((await loadSettings({ configDir: cfgDir, defaultsDir })).prompts.routing, "utf8"), "R1");
  await writeFile(settingsFile, JSON.stringify({ router: { backend: "claude", model: "haiku" }, prompts: { agentThread: "mine.md" } }));
  const mixed = await loadSettings({ configDir: cfgDir, defaultsDir }); // a user path overrides its own key only
  assert.equal(mixed.prompts.agentThread, join(cfgDir, "mine.md"));
  assert.equal(mixed.prompts.routing, join(defaultsDir, "routing-prompt.md"));
  await rm(settingsFile);
  await loadSettings({ configDir: cfgDir, defaultsDir });
  const edited = (await readFile(settingsFile, "utf8")).replace("haiku", "haiku-custom");
  await writeFile(settingsFile, edited);
  const second = await loadSettings({ configDir: cfgDir, defaultsDir });
  assert.equal(second.router.model, "haiku-custom");
  assert.equal(await readFile(settingsFile, "utf8"), edited);
  // ai. Regression caught: settings without a telegram section fail to load or turn the telegram interface on.
  await writeFile(settingsFile, JSON.stringify({ router: { backend: "claude", model: "haiku" }, prompts: { routing: "prompts/routing-prompt.md", agentThread: "prompts/agent-thread.md" } }));
  assert.deepEqual((await loadSettings({ configDir: cfgDir, defaultsDir })).telegram, { enabled: false, allowedUserIds: [] });
  // Regression caught: the panel setting is missing from the defaults (enabled on 7333) or accepts a port that cannot listen.
  assert.deepEqual((await loadSettings({ configDir: cfgDir, defaultsDir })).panel, { enabled: true, port: 7333 });
  await writeFile(settingsFile, JSON.stringify({ router: { backend: "claude", model: "haiku" }, prompts: { routing: "prompts/routing-prompt.md", agentThread: "prompts/agent-thread.md" }, panel: { port: 70000 } }));
  await assert.rejects(loadSettings({ configDir: cfgDir, defaultsDir }), /panel\.port/);
  await writeFile(settingsFile, JSON.stringify({ router: { backend: "jev", baseUrl: "u" }, prompts: {} }));
  await assert.rejects(loadSettings({ configDir: cfgDir, defaultsDir }), (e: Error) => e.message.includes(settingsFile) && e.message.includes("router.model"));





  // ad. Regression caught: a legacy settings file (no "backend", jev model name) makes claude request a jev model.
  await writeFile(settingsFile, JSON.stringify({ router: { baseUrl: "https://x", model: "jev-latest" }, prompts: { routing: "prompts/routing-prompt.md", agentThread: "prompts/agent-thread.md" } }));
  assert.deepEqual((await loadSettings({ configDir: cfgDir, defaultsDir })).router, { backend: "claude", baseUrl: "https://x", model: "haiku", agentModel: "opus" });



  passed = true;
} finally {
  await finish(passed);
}
