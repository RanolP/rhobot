// Checks: a page read in a browser (src/web/render.ts) gives up on one that never settles. Run alone: node scripts/checks/browser-busy.ts.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { renderPage } from "../../src/web/render.ts";
import { finish } from "../check-light.ts";

let passed = false;
try {
  // Regression caught: a page whose script never yields held web_read for 17 minutes, and the waiting deploy with it.
  let busy = 0;
  const site = createServer((_req, res) => { busy++; res.setHeader("content-type", "text/html"); res.end("<body>x<script>addEventListener('load', () => setTimeout(() => { for (;;); }, 0));</script></body>"); });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  try {
    // On a busy machine the browser itself may not have started within the first limit.
    for (const limitMs of [300, 1000, 5000]) {
      if (busy === 0) await assert.rejects(renderPage(`http://site.example:${(site.address() as { port: number }).port}/`, async () => "127.0.0.1", { limitMs, quietMs: 40 }), new RegExp(`did not settle within ${limitMs / 1000}s`));
    }
    assert.ok(busy > 0, "the page was never opened");
  } finally {
    site.close();
  }
  passed = true;
} finally {
  await finish(passed);
}
