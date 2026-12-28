// Checks: an open page hears of a new build. That the browser app builds: panel-bundle.ts. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { finish, until } from "../check-light.ts";
import { get, openPanel } from "../check-panel.ts";

let passed = false;
try {
  // Regression caught: the web process changed its pages and an open panel was never told (this process did not restart), or
  // it went away and the page kept a build nobody serves.
  let build: string | undefined = "one";
  let asked = 0;
  const live = await openPanel({}, { webBuild: () => build, hereBuild: async () => `here ${++asked}`, beatMs: 5 });
  const r = (await get(live, "/api/stream")).stream();
  let text = "";
  const builds = () => [...text.matchAll(/event: build\ndata: ([^\n]*)\n/g)].map((m) => (JSON.parse(m[1] as string) as { id: string }).id);
  const reading = (async () => { for (let c = await r.read(); !c.done; c = await r.read()) text += new TextDecoder().decode(c.value); })();
  await until(() => builds().length === 1, "the web process's build on connect");
  build = "two";
  await until(() => builds().length === 2, "the build of a replaced web process");
  build = undefined;
  await until(() => builds().length === 3, "this process's own build once no web process runs");
  // Its own is asked for only then, and once: that bundles the app.
  assert.deepEqual([builds(), asked], [["one", "two", "here 1"], 1]);
  await r.cancel();
  await reading;
  await live.close();
  passed = true;
} finally {
  await finish(passed);
}
