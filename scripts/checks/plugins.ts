// Checks: plugins. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PluginDirectory } from "../../src/plugins/loader.ts";
import { finish, logs, tmp, until } from "../check-light.ts";

/**
 * Resolves once the directory's watcher delivers events. macOS FSEvents starts its stream asynchronously, so an edit right after
 * start() can be lost for good (no wait is long enough); a probe plugin is rewritten until it loads, then removed.
 */
async function watching(dir: string, loaded: PluginDirectory): Promise<void> {
  const seen = () => loaded.rules.some((r) => r.name === "watch-probe");
  const deadline = Date.now() + 15_000;
  for (let n = 0; !seen(); n++) {
    if (Date.now() > deadline) assert.fail(`no watch events from ${dir}`);
    await writeFile(join(tmp, "watch-probe.new"), `export default { name: "watch-probe", evaluate() { return "pass"; } }; // ${n}`);
    await rename(join(tmp, "watch-probe.new"), join(dir, "99-watch-probe.js"));
    for (let i = 0; i < 25 && !seen(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await rm(join(dir, "99-watch-probe.js"));
  await until(() => !seen(), "watch probe to unload");
}

let passed = false;
try {
  // ba. Regression caught: rule plugins do not load in file-name order or do not hot reload, or the first non-pass verdict does not win.
  const rulesDir = join(tmp, "rule-plugins");
  const rulePlugin = (name: string, verdict: string) => `export default { name: "${name}", evaluate() { return ${verdict}; } };`;
  await mkdir(rulesDir, { recursive: true });
  await writeFile(join(rulesDir, "20-debounce.js"), rulePlugin("debounce", '{ key: "k", quietMs: 5, maxWaitMs: 50 }'));
  await writeFile(join(rulesDir, "10-first.js"), rulePlugin("first", '"pass"'));
  await writeFile(join(rulesDir, "30-drop.js"), rulePlugin("drop", '"drop"'));
  const rulePlugins = new PluginDirectory(rulesDir, (m) => logs.push(m));
  await rulePlugins.start();
  await until(() => rulePlugins.rules.length === 3, "rule plugins to load");
  assert.deepEqual(rulePlugins.rules.map((r) => r.name), ["first", "debounce", "drop"]);
  const probe = { id: "p", type: "x", source: "s", payload: null, createdAt: "" };
  assert.deepEqual(rulePlugins.rules.map((r) => r.evaluate(probe)), ["pass", { key: "k", quietMs: 5, maxWaitMs: 50 }, "drop"]);
  await watching(rulesDir, rulePlugins);
  // Written aside and renamed in: a watcher that read a half-written file would log a load failure.
  await writeFile(join(tmp, "20-debounce.js.new"), rulePlugin("debounce", '"drop"'));
  await rename(join(tmp, "20-debounce.js.new"), join(rulesDir, "20-debounce.js"));
  await until(() => rulePlugins.rules[1]?.evaluate(probe) === "drop", "rule hot reload");
  assert.equal(rulePlugins.interfaces.length, 0);
  await rulePlugins.stop();

  // bab. Regression caught: a reload leaves the old version running (no dispose, or dispose after the new start), a broken edit
  // disposes the last good version, or deleting a file or stopping the directory does not dispose what is loaded.
  const lifeDir = join(tmp, "life-plugins");
  await mkdir(lifeDir, { recursive: true });
  const life: string[] = [];
  (globalThis as { __life?: string[] }).__life = life;
  const lifePlugin = (v: string) => `export default { name: "life", evaluate() { return "pass"; }, start() { globalThis.__life.push("start ${v}"); }, dispose() { globalThis.__life.push("dispose ${v}"); } };`;
  const writeAside = async (name: string, text: string) => {
    await writeFile(join(tmp, `${name}.new`), text);
    await rename(join(tmp, `${name}.new`), join(lifeDir, name));
  };
  await writeFile(join(lifeDir, "life.js"), lifePlugin("v1"));
  await writeFile(join(lifeDir, "other.js"), `export default { name: "other", evaluate() { return "pass"; }, dispose() { globalThis.__life.push("dispose other"); } };`);
  const lifePlugins = new PluginDirectory(lifeDir, (m) => logs.push(m));
  await lifePlugins.start();
  await until(() => lifePlugins.rules.length === 2 && life.includes("start v1"), "lifecycle plugins to load");
  await watching(lifeDir, lifePlugins);
  await writeAside("life.js", lifePlugin("v2"));
  await until(() => life.includes("start v2"), "lifecycle reload");
  assert.deepEqual(life, ["start v1", "dispose v1", "start v2"]);
  await writeAside("life.js", "export default {");
  await until(() => logs.some((m) => m.startsWith("plugin life.js not loaded")), "broken edit reported");
  logs.splice(0, logs.length, ...logs.filter((m) => !m.startsWith("plugin life.js not loaded"))); // expected
  assert.deepEqual(life, ["start v1", "dispose v1", "start v2"]);
  assert.equal(lifePlugins.rules.length, 2);
  await rm(join(lifeDir, "other.js"));
  await until(() => life.includes("dispose other"), "deleted plugin disposed");
  assert.equal(lifePlugins.rules.length, 1);
  await lifePlugins.stop();
  assert.deepEqual(life, ["start v1", "dispose v1", "start v2", "dispose other", "dispose v2"]);
  assert.equal(lifePlugins.rules.length, 0);






  passed = true;
} finally {
  await finish(passed);
}
