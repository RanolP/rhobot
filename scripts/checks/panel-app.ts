// Checks: the panel's browser app builds. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { finish } from "../check-light.ts";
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
      await panel.close();
    }
  passed = true;
} finally {
  await finish(passed);
}
