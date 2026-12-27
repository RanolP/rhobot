// Checks: what the panel's live stream pushes, and when. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { finish, until } from "../check-light.ts";
import { get, openPanel } from "../check-panel.ts";

let passed = false;
try {
    // Regression caught: an info page polls, misses a change, or is told to read again when only a source's poll time moved.
    {
      let polled = 0;
      let mcpError = "boom";
      let good = "one";
      const live = await openPanel({ deploy: () => ({ good }), mcp: () => [{ name: "demo", state: "failed" as const, lastError: mcpError }], sources: () => [{ source: "Watch", target: "x", lastPollAt: new Date(polled++).toISOString() }] }, { beatMs: 5 });
      const follow = async (page: string) => {
        const r = ((await get(live, `/api/stream?page=${page}`)).body as ReadableStream<Uint8Array>).getReader();
        const stamps: string[] = [];
        const reading = (async () => {
          let text = "";
          for (let c = await r.read(); !c.done; c = await r.read()) {
            text += new TextDecoder().decode(c.value);
            stamps.splice(0, stamps.length, ...[...text.matchAll(/event: page\ndata: ([^\n]*)\n/g)].map((m) => (JSON.parse(m[1] as string) as { stamp: string }).stamp));
          }
        })();
        return { stamps, stop: async () => { await r.cancel(); await reading; } };
      };
      const [status, settings] = await Promise.all([follow("status"), follow("settings")]);
      await until(() => status.stamps.length === 1 && settings.stamps.length === 1, "a page's stamp on connect");
      const before = polled;
      // By the third look what the second one found has long been delivered; status is looked at four times as often.
      await until(() => polled > before + 2, "the settings stamp to be taken again and again");
      assert.deepEqual([status.stamps.length, settings.stamps.length], [1, 1], "an unchanged page was pushed");
      mcpError = "other";
      good = "two";
      await until(() => status.stamps.length === 2 && settings.stamps.length === 2, "a changed page's stamp");
      await Promise.all([status.stop(), settings.stop()]);
      assert.equal((await get(live, "/api/stream?page=nope")).status, 400);
      // Several windows on screen: one stream stamps the page of each.
      assert.equal((await get(live, "/api/stream?page=status&page=nope")).status, 400);
      const both = ((await get(live, "/api/stream?page=status&page=settings")).body as ReadableStream<Uint8Array>).getReader();
      const stamped = new Set<string>();
      for (let text = ""; stamped.size < 2; ) {
        const c = await both.read();
        if (c.done) break;
        text += new TextDecoder().decode(c.value);
        for (const m of text.matchAll(/event: page\ndata: ([^\n]*)\n/g)) stamped.add((JSON.parse(m[1] as string) as { name: string }).name);
      }
      await both.cancel();
      assert.deepEqual([...stamped].sort(), ["settings", "status"]);
      await live.close();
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
