// Checks: the panel's browser app builds and is served. It loads no panel.ts, so only a change to the app or its pages runs
// it. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { pagesBuild, servePages } from "../../src/panel/pages.ts";
import { ask } from "../check-http.ts";
import { finish, logs } from "../check-light.ts";

let passed = false;
try {
  const server = createServer((req, res) => void servePages(req, res, req.url ?? "", (m) => logs.push(m)).then((served) => served || res.writeHead(404).end()));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  // Regression caught: the panel app (built on first request, outside typecheck's reach) fails to bundle, e.g. a browser
  // dependency that does not resolve or a .tsx that does not compile, and the chat page comes up blank; or the composer is
  // not the editor any more.
  const [app, hls, other] = await Promise.all([ask(port, "/app.js"), ask(port, "/hls.js"), ask(port, "/else.js")]);
  const js = await app.text();
  assert.deepEqual([app.status, hls.status, other.status], [200, 200, 404], js.slice(0, 200));
  for (const word of ["cm-mention", "Message rhobot", "rhobot:refresh"]) assert.ok(js.length > 10_000 && js.includes(word), `the panel bundle lacks ${word}`);
  assert.ok((await hls.text()).length > 100_000, "hls.js is not served");
  assert.match(await pagesBuild(), /^[0-9a-f]{12}$/);
  await new Promise((resolve) => server.close(resolve));
  passed = true;
} finally {
  await finish(passed);
}
