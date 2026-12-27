// Checks: the proxy in front of the running version. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { startProxy } from "../../src/supervisor/proxy.ts";
import { finish } from "../check-light.ts";

let passed = false;
try {
  // bv2. The proxy holds a request during a handover gap and forwards it once a target exists.
  {
    const seenHosts: (string | undefined)[] = [];
    const upstream = createServer((req, res) => { seenHosts.push(req.headers.host); res.end(`upstream:${req.url}`); });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upPort = (upstream.address() as { port: number }).port;
    const proxy = await startProxy({ port: 0, holdMs: 5_000 });
    let settled = false;
    const pending = fetch(`http://127.0.0.1:${proxy.port}/hello`).then(async (r) => { settled = true; return [r.status, await r.text()] as const; });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(settled, false); // held, not refused and not 5xx
    assert.equal(seenHosts.length, 0);
    proxy.setTarget(upPort);
    assert.deepEqual(await pending, [200, "upstream:/hello"]);
    assert.equal(seenHosts[0], `127.0.0.1:${upPort}`);
    // Regression caught: the proxy rewrites Host to the upstream's, so a DNS-rebinding request (foreign Host) was forwarded.
    const viaHost = (host: string) => new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port: proxy.port, path: "/x", headers: { host } }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on("error", reject);
      req.end();
    });
    assert.deepEqual([await viaHost("evil.example"), await viaHost(`127.0.0.1:${proxy.port}`)], [403, 200]);
    // Pages go to the web process, even while the main one is being replaced; data and logins never do.
    const web = createServer((req, res) => void res.end(`web:${req.url}`));
    await new Promise<void>((resolve) => web.listen(0, "127.0.0.1", resolve));
    proxy.setWebTarget((web.address() as { port: number }).port);
    const read = async (path: string, init?: RequestInit) => (await fetch(`http://127.0.0.1:${proxy.port}${path}`, init)).text();
    for (const path of ["/", "/threads/x", "/app.js"]) assert.equal(await read(path), `web:${path}`);
    for (const path of ["/api/state", "/?token=t", "/?login=c", "/healthz"]) assert.equal(await read(path), `upstream:${path}`);
    assert.equal(await read("/", { method: "POST", body: "x" }), "upstream:/");
    // Regression caught: a request line that is no URL threw inside the proxy, which would take the supervisor down.
    const odd = await new Promise<number | undefined>((resolve, reject) => httpRequest({ host: "127.0.0.1", port: proxy.port, path: "//", headers: { host: `127.0.0.1:${proxy.port}` } }, (res) => { res.resume(); resolve(res.statusCode); }).on("error", reject).end());
    assert.equal(odd, 200);
    proxy.setTarget(undefined);
    assert.equal(await read("/status"), "web:/status");
    proxy.setTarget(upPort);
    // The web process is gone before anyone noticed: the main one answers with its own copy.
    await new Promise<void>((resolve) => { web.closeAllConnections(); web.close(() => resolve()); });
    assert.equal(await read("/status"), "upstream:/status");
    proxy.setTarget(undefined);
    const shortProxy = await startProxy({ port: 0, holdMs: 20 });
    assert.equal((await fetch(`http://127.0.0.1:${shortProxy.port}/`)).status, 503); // gives up only after holdMs
    await shortProxy.close();
    await proxy.close();
    await new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); });
  }

  // bv2s. Regression caught: a stream open when a deploy replaced the child stayed open on the browser's side with nothing
  // behind it, so the panel neither reconnected nor got that connection back (a browser has six).
  {
    const streaming = createServer((_req, res) => void res.writeHead(200, { "content-type": "text/event-stream" }).write("data: a\n\n"));
    await new Promise<void>((resolve) => streaming.listen(0, "127.0.0.1", resolve));
    const proxy = await startProxy({ port: 0 });
    proxy.setTarget((streaming.address() as { port: number }).port);
    const reader = ((await fetch(`http://127.0.0.1:${proxy.port}/api/stream`)).body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    streaming.closeAllConnections();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const end = await Promise.race([reader.read().then(() => "ended", () => "cut"), new Promise<string>((resolve) => { timer = setTimeout(() => resolve("open"), 3_000); })]);
    clearTimeout(timer);
    assert.equal(end, "cut");
    await proxy.close();
    await new Promise<void>((resolve) => streaming.close(() => resolve()));
  }
passed = true;
} finally {
  await finish(passed);
}
