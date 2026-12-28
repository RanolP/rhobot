// Checks: the panel's browser app builds, and an open page hears of a new build. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { finish, until } from "../check-light.ts";
import { get, openPanel } from "../check-panel.ts";

let passed = false;
try {
    // Regression caught: the panel app (built on first request, outside typecheck's reach) fails to bundle, e.g. a browser
    // dependency that does not resolve, and the chat page comes up blank; or the composer is not the editor any more.
    {
      const { appBundle } = await import("../../src/panel/bundle.ts");
      const js = await appBundle();
      assert.ok(js.length > 10_000 && js.includes("cm-mention") && js.includes("Message rhobot"), "panel bundle lacks the composer editor");
      // Regression caught: a .tsx that does not compile reached a deploy.
      const panel = await openPanel();
      const appJs = await get(panel, "/app.js");
      assert.equal(appJs.status, 200, await appJs.clone().text());
      assert.ok((await appJs.text()).includes("rhobot:refresh"));
      const hls = await get(panel, "/hls.js");
      assert.ok(hls.status === 200 && (await hls.text()).length > 100_000, "hls.js is not served");
      await panel.close();
    }
    // Regression caught: the web process changed its pages and an open panel was never told (this process did not restart), or
    // it went away and the page kept a build nobody serves.
    {
      let build: string | undefined = "one";
      const live = await openPanel({}, { webBuild: () => build, beatMs: 5 });
      const r = ((await get(live, "/api/stream")).body as ReadableStream<Uint8Array>).getReader();
      let text = "";
      const builds = () => [...text.matchAll(/event: build\ndata: ([^\n]*)\n/g)].map((m) => (JSON.parse(m[1] as string) as { id: string }).id);
      const reading = (async () => { for (let c = await r.read(); !c.done; c = await r.read()) text += new TextDecoder().decode(c.value); })();
      await until(() => builds().length === 1, "the web process's build on connect");
      build = "two";
      await until(() => builds().length === 2, "the build of a replaced web process");
      build = undefined;
      await until(() => builds().length === 3, "this process's own build once no web process runs");
      assert.deepEqual(builds().slice(0, 2), ["one", "two"]);
      assert.match(builds()[2] ?? "", /^[0-9a-f]{12}$/);
      await r.cancel();
      await reading;
      await live.close();
    }
  passed = true;
} finally {
  await finish(passed);
}
