// Checks: an app with a window (A2UI) on the panel's canvas. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { Orchestrator } from "../../src/orchestrator/orchestrator.ts";
import { ThreadRegistry } from "../../src/orchestrator/threads.ts";
import type { WorkLog } from "../../src/panel/work.ts";
import { ScriptedRouter } from "../../src/router/scripted.ts";
import { foldSurfaces, showSurfaces } from "../../src/threads/a2ui.ts";
import { finish, logs, tmp } from "../check-light.ts";
import { get, openPanel, post } from "../check-panel.ts";

const dir = join(tmp, "apps");
let turns = 0;
const host = new Orchestrator({ router: new ScriptedRouter(() => "Unspecified"), interfaces: () => [], threadHandler: { name: "threads", receive: async () => { turns++; } }, unspecifiedFile: join(dir, "u.jsonl"), dataDir: dir, log: (m) => logs.push(m) });
const app = await openPanel({ threads: () => host.threads.list().map((t) => ({ id: t.id, origin: t.origin })), conversation: (id) => host.threadLog(id), uiEdit: (id, message) => host.threads.has(id) && (host.threads.recordUi(id, message), true) });

let passed = false;
try {
  // Listed for the canvas; what the user sets in it is kept a path at a time beside what the agent changes, moves the work
  // stamp, starts no turn and outlives a restart; the agent reads it back.
  const maker = host.threads.open({ interface: "Console" }).id;
  const say = (...messages: unknown[]) => showSurfaces(messages, [...host.threads.ui(maker)], (m) => host.threads.recordUi(maker, m));
  say({ version: "1.0", createSurface: { surfaceId: "plan", metadata: { window: "동선" }, dataModel: { rows: [{ done: false }, { done: false }], by: "bus" } } });
  const work = async () => (await (await get(app, `/api/work?id=${maker}`)).json()) as WorkLog;
  assert.deepEqual((await work()).apps, [], "an app is out before it has anything in it");
  say({ version: "1.0", updateComponents: { surfaceId: "plan", components: [{ id: "root", component: "Text", text: "x" }] } }, { version: "1.0", createSurface: { surfaceId: "once", components: [{ id: "root", component: "Text", text: "y" }] } });
  const made = await work();
  assert.deepEqual(made.apps?.map((a) => [a.id, a.title]), [["plan", "동선"]]);
  const edit = (body: object, cookie = true) => post(app, "/api/ui/edit", { threadId: maker, surfaceId: "plan", ...body }, cookie);
  const { rev } = (await (await edit({ edits: [{ path: "/rows/1/done", value: true }] })).json()) as { rev?: number };
  say({ version: "1.0", updateDataModel: { surfaceId: "plan", path: "/by", value: "train" } });
  const after = await work();
  assert.deepEqual(after.apps?.[0]?.dataModel, { rows: [{ done: false }, { done: true }], by: "train" });
  assert.ok(after.stamp !== made.stamp && typeof rev === "number" && rev > (made.apps?.[0]?.rev ?? 0) && (after.apps?.[0]?.rev ?? 0) > rev);
  await host.idle();
  assert.equal(turns, 0);
  const refused = [await edit({ edits: [{ path: "rows", value: 1 }] }), await edit({ edits: "x" }), await edit({ surfaceId: "gone", edits: [] }), await edit({ edits: [] }, false)];
  for (const answer of refused) await answer.arrayBuffer();
  assert.deepEqual(refused.map((answer) => answer.status), [400, 400, 404, 401]);
  const kept = host.threads.ui(maker).length;
  assert.match(say({ version: "1.0", updateComponents: { surfaceId: "plan", components: [] } }), /Nothing changed[\s\S]*window "동선"[\s\S]*"done":true/);
  assert.throws(() => say({ version: "1.0", updateDataModel: { surfaceId: "plan", path: "/by", value: "x" } }, { version: "1.0", updateDataModel: { surfaceId: "typo", value: 1 } }), /no surface typo.*open: plan, once/);
  assert.throws(() => say({ version: "1.0", createSurface: { surfaceId: "z", metadata: { window: " " } } }), /metadata\.window/);
  assert.equal(host.threads.ui(maker).length, kept, "a read or a refused call left something behind");
  assert.deepEqual(foldSurfaces(new ThreadRegistry(join(dir, "threads"), () => {}).ui(maker)).find((s) => s.id === "plan")?.dataModel, after.apps?.[0]?.dataModel);
  say({ version: "1.0", deleteSurface: { surfaceId: "plan" } });
  assert.deepEqual((await work()).apps, []);
  // Regression caught: the agent says a part is there while it stands below what the window shows.
  const html = (height?: number) => [{ id: "roll", component: "Html", html: "<p>x</p>", ...(height === undefined ? {} : { height }) }];
  assert.match(say({ version: "1.0", createSurface: { surfaceId: "tall", components: html(1200) } }), /"roll" is 1200px high.*below the fold/);
  assert.match(say({ version: "1.0", updateComponents: { surfaceId: "tall", components: html(1300) } }), /1300px high/);
  for (const quiet of [{ updateDataModel: { surfaceId: "tall", value: { a: 1 } } }, { updateComponents: { surfaceId: "tall", components: [] } }, { updateComponents: { surfaceId: "tall", components: html(400) } }, { updateComponents: { surfaceId: "tall", components: html() } }]) {
    assert.doesNotMatch(say({ version: "1.0", ...quiet }), /below the fold/);
  }
  passed = true;
} finally {
  await app.close();
  await finish(passed);
}
