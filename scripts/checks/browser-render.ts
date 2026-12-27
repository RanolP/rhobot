// Checks: browser-render (src/web/render.ts, a page read in a real headless Chrome, so apart from the other web checks). Run alone: node scripts/checks/browser-render.ts.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { CHROME_PATHS } from "../../src/browser/hub.ts";
import { publicAddress } from "../../src/web/read.ts";
import { renderPage } from "../../src/web/render.ts";
import { finish } from "../check-light.ts";

let passed = false;
try {
  // Regression caught: a public page rendered for web_read redirected the browser to a service on this Mac, or its script
  // fetched one, and the answer came back as the page's text.
  if (CHROME_PATHS.some((p) => existsSync(p))) {
    let reached = 0;
    const local = createServer((_req, res) => { reached++; res.setHeader("access-control-allow-origin", "*"); res.end("LOCAL SECRET"); });
    await new Promise<void>((r) => local.listen(0, "127.0.0.1", r));
    const secret = `http://127.0.0.1:${(local.address() as { port: number }).port}/`;
    const site = createServer((req, res) => {
      if (req.url === "/away") { res.writeHead(302, { location: secret }); res.end(); return; }
      res.setHeader("content-type", "text/html");
      if (req.url === "/busy") { res.end("<body>x<script>addEventListener('load', () => setTimeout(() => { for (;;); }, 0));</script></body>"); return; }
      res.end(`<body><p id=o>start</p><script>o.textContent = "built by script"; fetch(${JSON.stringify(secret)}).then((r) => r.text()).then((t) => { o.textContent += t; }).catch(() => { o.textContent += " refused"; });</script></body>`);
    });
    await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
    const port = (site.address() as { port: number }).port;
    // site.example stands for a public host; every other name and address goes through the real rule.
    const at = async (host: string) => (host === "site.example" ? "127.0.0.1" : publicAddress(host));
    try {
      const [built, away] = await Promise.all([
        renderPage(`http://site.example:${port}/`, at),
        renderPage(`http://site.example:${port}/away`, at).catch(() => undefined),
        // Regression caught: a page whose script never yields held web_read for 17 minutes, and the waiting deploy with it.
        assert.rejects(renderPage(`http://site.example:${port}/busy`, at, 1_500), /did not settle within 1.5s/),
      ]);
      assert.match(built.text, /^built by script refused$/);
      assert.ok(away === undefined || !away.html.includes("LOCAL SECRET"), away?.html);
      assert.equal(reached, 0);
    } finally {
      local.close();
      site.close();
    }
  }
  passed = true;
} finally {
  await finish(passed);
}
