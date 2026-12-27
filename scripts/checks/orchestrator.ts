// Checks: the orchestrator's basics: routing, threads, the sinks and plugin interfaces. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Event } from "../../src/orchestrator/event.ts";
import { Orchestrator } from "../../src/orchestrator/orchestrator.ts";
import { PluginDirectory } from "../../src/plugins/loader.ts";
import { ScriptedRouter } from "../../src/router/scripted.ts";
import type { ThreadHandler } from "../../src/threads/thread-handler.ts";
import { finish, logs, tmp, until } from "../check-light.ts";

const pluginDir = join(tmp, "plugins");
const unspecifiedFile = join(tmp, "data", "unspecified.jsonl");
const seenByPlugin: { describe: string; payload: unknown }[] = [];
Reflect.set(globalThis, "rhobotCheckSeen", seenByPlugin);

const echoPlugin = (describe: string, transform: string) => `export default {
  name: "echo", describe: "${describe}",
  deliver(event) { globalThis.rhobotCheckSeen.push({ describe: "${describe}", payload: ${transform} }); },
};`;

const seenByHandler: Event[] = [];
const handler: ThreadHandler = {
  name: "threads",
  receive(event, ctx) {
    seenByHandler.push(event);
    if (event.type === "user") ctx.emit({ type: "echo", payload: event.payload });
  },
};

const routed: Event[] = [];
const router = new ScriptedRouter(({ state, criteria }) => {
  routed.push(state);
  switch (state.type) {
    case "user": return "새 스레드";
    case "echo": return "Null";
    case "mystery": return "Unspecified";
    case "thread-start": return "새 스레드";
    case "thread-follow": return Object.keys(criteria).filter((label) => label.startsWith("thread:")).at(-1) ?? "Unspecified";
    case "message": return "echo"; // the Orchestrator interface picks the plugin interface
    default: return "Unspecified";
  }
});

// Written aside and renamed in: under load the directory watcher read a half-written echo.js and logged it as not loaded.
async function writePlugin(name: string, text: string): Promise<void> {
  const aside = join(tmp, `.${name}.tmp`);
  await writeFile(aside, text);
  await rename(aside, join(pluginDir, name));
}

const plugins = new PluginDirectory(pluginDir, (message) => logs.push(message));
const orchestrator = new Orchestrator({ router, interfaces: () => plugins.interfaces, threadHandler: handler, unspecifiedFile, dataDir: join(tmp, "data"), log: (m) => logs.push(m) });

let passed = false;
try {
  // Written before start so the initial scan loads it: waiting on fs.watch here timed out under a concurrent deploy gate.
  await mkdir(pluginDir, { recursive: true });
  await writePlugin("echo.js", echoPlugin("echo v1", "event.payload"));
  await plugins.start();
  await until(() => plugins.interfaces.length === 1, "plugin to load");

  orchestrator.start();

  // a. Regression caught: the orchestrator fails to boot, or an incoming event is offered an interface (plugin "echo") instead of only threads / new thread / the sinks.
  orchestrator.submit("check", { type: "user", payload: "hi" });
  await orchestrator.idle();
  const labels = Object.keys(router.requests[0]?.criteria ?? {}).sort();
  assert.deepEqual(labels, ["Null", "Unspecified", "새 스레드"]);

  // b. Regression caught: a thread handler's emitted event is lost, the loop never terminates once the router says Null, or a thread opened by a non-interface source gets a wrong origin.
  assert.deepEqual(routed.map((e) => e.type), ["user", "echo"]);
  assert.equal(routed[1]?.source, "threads");
  assert.equal(routed[1]?.payload, "hi");
  await orchestrator.idle();
  assert.equal(routed.length, 2);
  assert.deepEqual(orchestrator.threads.list()[0]?.origin, { interface: "Orchestrator" });

  // c. Regression caught: events sent to Unspecified vanish instead of being appended to the human-review file.
  orchestrator.submit("check", { type: "mystery", payload: { n: 1 } });
  await orchestrator.idle();
  const lines = (await readFile(unspecifiedFile, "utf8")).trim().split("\n");
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0] ?? "").event.type, "mystery");

  // d. Regression caught: "새 스레드" does not create an id, or the next event opens a second thread instead of reusing the chosen one.
  const threadsBeforeD = orchestrator.threads.list().length;
  orchestrator.submit("check", { type: "thread-start" });
  await orchestrator.idle();
  const thread = orchestrator.threads.list().at(-1);
  assert.ok(thread, "thread opened");
  assert.equal(orchestrator.threads.list().length, threadsBeforeD + 1);
  assert.equal(seenByHandler.at(-1)?.threadId, thread.id);
  orchestrator.submit("check", { type: "thread-follow" });
  await orchestrator.idle();
  assert.equal(orchestrator.threads.list().length, threadsBeforeD + 1);
  assert.equal(seenByHandler.at(-1)?.threadId, thread.id);
  assert.ok(router.requests.at(-1)?.criteria[`thread:${thread.id}`], "open thread offered as a destination");

  // e. Regression caught: editing a plugin interface keeps running the cached old module, or a message the Orchestrator interface routes never reaches the plugin.
  orchestrator.submit("check", { type: "message", payload: "hi", target: { interface: "Orchestrator" } });
  await orchestrator.idle();
  assert.deepEqual(seenByPlugin.at(-1), { describe: "echo v1", payload: "hi" });
  await writePlugin("echo.js", echoPlugin("echo version two", "String(event.payload).toUpperCase()"));
  await until(() => plugins.interfaces.some((i) => i.describe === "echo version two"), "hot reload");
  orchestrator.submit("check", { type: "message", payload: "hi", target: { interface: "Orchestrator" } });
  await orchestrator.idle();
  assert.deepEqual(seenByPlugin.at(-1), { describe: "echo version two", payload: "HI" });
  assert.ok(Object.keys(router.requests.at(-1)?.criteria ?? {}).includes("echo"), "a message is offered the interfaces");

  await plugins.stop();
  await orchestrator.stop();
  passed = true;
} finally {
  await finish(passed);
}
