// Checks: dev-server, a code task's dev server in the panel. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEV_PATH, devPage, forwardDev } from "../../src/code/dev-proxy.ts";
import { devProfile, DevServers } from "../../src/code/dev-server.ts";
import { keepIn } from "../../src/durable/kept.ts";
import { SITE_PAGE_SCRIPT, SITE_PANEL_SCRIPT } from "../../src/panel/site-bridge.ts";
import { runCommand } from "../../src/supervisor/releases.ts";
import { tmp, finish } from "../check-light.ts";

const freePort = (): Promise<number> => new Promise((resolve) => { const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address() as AddressInfo; s.close(() => resolve(port)); }); });

let passed = false;
const all: DevServers[] = [];
try {
  // The page asks its own root; here that is the panel's.
  const page = devPage('<!doctype html><html><head><title>x</title></head><body><img src="/a.png"><a href="//other/x">o</a></body></html>', "/api/dev/k/");
  assert.ok(page.includes('src="/api/dev/k/a.png"') && page.includes('href="//other/x"') && page.indexOf("<script>") < page.indexOf("<title>"), page);
  // Regression caught: the fonts a page loads by script were asked of the panel, which has none.
  const fonts = devPage('<style>a{background:url(/b.png)}</style><script>new FontFace("x", `url("/f.woff2")`); "url(//other/x)"</script>', "/api/dev/k/");
  assert.ok(fonts.includes("url(/api/dev/k/b.png)") && fonts.includes('url("/api/dev/k/f.woff2")') && fonts.includes("url(//other/x)"), fonts);
  assert.equal(DEV_PATH.exec(`/api/dev/${"a".repeat(32)}/api/list`)?.[2], "/api/list");
  assert.equal(DEV_PATH.exec("/api/dev/short/api/list"), null);

  // Regression caught: through a tunnel with a login in front, a page's own requests (no cookie) were turned away: no fonts, no saving.
  {
    const base = `/api/dev/${"a".repeat(32)}/`, origin = "https://panel.test";
    const asked: string[] = [];
    let closed = false;
    const loggedIn = async (path: string, init: RequestInit) => {
      asked.push(`${init.method} ${path} ${init.redirect} ${init.body ? new TextDecoder().decode(init.body as ArrayBuffer) : ""}`.trim());
      if (path.endsWith("/events")) {
        return new Response(new ReadableStream({ start(c) { init.signal?.addEventListener("abort", () => { closed = true; c.error(init.signal?.reason); }); c.enqueue(new TextEncoder().encode("data: 1\n\nevent: x\nda")); c.enqueue(new TextEncoder().encode("ta: 2\n\n")); } }));
      }
      return new Response(new Uint8Array([0, 255, 128]), { status: path.endsWith("/none") ? 404 : 200 });
    };
    type Heard = (e: unknown) => void;
    const inPanel: Heard[] = [], inPage: Heard[] = [];
    const panelWindow = { postMessage: (data: unknown) => inPanel.forEach((h) => h({ data, source: pageWindow })) };
    const pageWindow: Record<string, any> = {
      parent: panelWindow,
      fetch: async () => { throw new Error("asked without the login"); },
      postMessage: (data: unknown) => inPage.forEach((h) => h({ data, source: panelWindow, stopImmediatePropagation() {} })),
      FontFace: class { source: unknown; constructor(_: string, source: unknown) { this.source = source; } async load() { return this; } },
    };
    const frame = { contentWindow: pageWindow, getAttribute: () => base, isConnected: true };
    new Function("addEventListener", "document", "location", "fetch", SITE_PANEL_SCRIPT)((_: string, h: Heard) => inPanel.push(h), { querySelectorAll: () => [frame] }, { origin }, loggedIn);
    // Node's Request takes whole addresses only.
    const PageRequest = class extends Request { constructor(u: string | Request, i?: RequestInit) { super(u instanceof Request ? u : new URL(u, origin + base), i); } };
    new Function("window", "addEventListener", "location", "XMLHttpRequest", "Request", `(${SITE_PAGE_SCRIPT})(${JSON.stringify(base)})`)(pageWindow, (_: string, h: Heard) => inPage.push(h), { origin, href: origin + base }, class { open() {} }, PageRequest);

    const font = await new pageWindow["FontFace"]("x", `url("${base}f.woff2")`).load();
    assert.deepEqual([...new Uint8Array(font.source as ArrayBuffer)], [0, 255, 128]);
    assert.equal((await pageWindow["fetch"]("/none")).status, 404);
    await pageWindow["fetch"]("/mark?c=1", { method: "POST", body: "v" });
    assert.deepEqual(asked, [`GET ${base}f.woff2 error`, `GET ${base}none error`, `POST ${base}mark?c=1 error v`]);
    // The panel's cookie goes with what it asks: a page must not get at the panel through it.
    const out = new Promise<{ failed?: string }>((r) => inPage.push((e) => { const { data } = e as { data: { devAnswer: string; failed?: string } }; if (data.devAnswer === "z") r(data); }));
    panelWindow.postMessage({ devAsk: "z", url: `${base}../../sidebar`, method: "GET" });
    assert.match((await out).failed ?? "", /not this server's path/);
    assert.equal(asked.length, 3);
    const events = new pageWindow["EventSource"]("/events");
    const heard: string[] = [];
    await new Promise<void>((r) => { events.onmessage = (e: MessageEvent) => heard.push(e.data); events.addEventListener("x", (e: MessageEvent) => { heard.push(`x${e.data}`); r(); }); });
    assert.deepEqual(heard, ["1", "x2"]);
    events.close();
    assert.ok(closed, "the panel lets go of a closed stream");
  }

  if (existsSync("/usr/bin/sandbox-exec")) {
    // Regression caught: git in a worktree under the denied ~/Library/Application Support failed ("Invalid path"), as it could not lstat that folder.
    const denied = join(homedir(), "Library", "Application Support");
    const under = join(denied, "rhobot-check-none", "code");
    const profile = devProfile({ dir: join(under, "work", "ct_1"), gitDir: join(under, "repo", ".git"), cacheDir: join(under, "cache") }, { privateDirs: [join(denied, "rhobot-check-none")], watch: false });
    const boxed = (...argv: string[]) => runCommand("/usr/bin/sandbox-exec", ["-p", profile, ...argv], tmp);
    const [seen, listed] = existsSync(denied) ? await Promise.all([boxed("/usr/bin/stat", "-f", "%N", denied), boxed("/bin/ls", denied)]) : [];
    assert.equal(seen?.code ?? 0, 0, seen?.output);
    assert.notEqual(listed?.code, 0, "what is in it stays hidden");

    const data = join(realpathSync(mkdtempSync(join(tmp, "dev-server-"))), "data");
    const dir = join(data, "code", "work", "ct_1");
    const cacheDir = join(data, "code", "cache");
    mkdirSync(dir, { recursive: true });
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(join(data, "secret.txt"), "hidden");
    // A server like the ones it is for: refuses a foreign Host and Origin, saves on POST, tells its page over SSE.
    writeFileSync(join(dir, "server.mjs"), `
      import { createServer } from "node:http";
      import { readFileSync, writeFileSync } from "node:fs";
      const port = Number(process.argv[2]), own = "127.0.0.1:" + port;
      const tried = (f) => { try { f(); return "yes"; } catch { return "no"; } };
      createServer((req, res) => {
        if (req.headers.host !== own) return res.writeHead(403).end("host");
        if (req.method === "POST") { if (req.headers.origin !== "http://" + own) return res.writeHead(403).end("origin"); writeFileSync("saved.txt", req.url); return res.end("ok"); }
        if (req.url === "/events") { res.writeHead(200, { "content-type": "text/event-stream" }); return res.write("data: 1\\n\\n"); }
        if (req.url === "/reach") return res.end(JSON.stringify({ secret: tried(() => readFileSync(${JSON.stringify(join(data, "secret.txt"))})), outside: tried(() => writeFileSync(${JSON.stringify(join(data, "out.txt"))}, "x")), token: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? "none", cookie: req.headers.cookie ?? "none" }));
        res.writeHead(200, { "content-type": "text/html", "set-cookie": "a=b" }).end("<head></head>hello");
      }).listen(port, "127.0.0.1");
    `);
    let network = ["localhost"];
    const make = () => { const d = new DevServers({ keep: keepIn(data), run: runCommand, place: async (id) => (id === "ct_1" ? { repo: "acme/web", dir, gitDir: join(dir, ".git"), cacheDir } : undefined), network: () => network, env: { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: "t" }, privateDirs: [data], readyMs: 15_000 }); all.push(d); return d; };
    const first = make();
    const port = await freePort();
    const command = `exec '${process.execPath}' server.mjs ${port}`;
    // What a command that ended left in its group is stopped too, though the group's leader is gone.
    const broken = await first.serve("t", { id: "ct_1", command: "sleep 60 >/dev/null 2>&1 & echo broken $!; exit 3", port }).then(() => "served", (e: Error) => e.message);
    const left = Number(/ended before[\s\S]*broken (\d+)/.exec(broken)?.[1]);
    assert.ok(left > 0, broken);
    assert.throws(() => process.kill(left, 0), /ESRCH/);
    network = [];
    await assert.rejects(first.serve("t", { id: "ct_1", command, port }), /code_network add localhost/);
    network = ["localhost"];
    const { site } = await first.serve("t", { id: "ct_1", command, port });
    const key = DEV_PATH.exec(site)?.[1] ?? "";
    assert.equal(first.port(key), port);

    let servers = first;
    const panel = createServer((req, res) => { const m = DEV_PATH.exec(req.url ?? ""); const at = servers.port(m?.[1] ?? ""); if (m === null || at === undefined) return void res.writeHead(404).end(); forwardDev(req, res, { port: at, base: `/api/dev/${m[1]}/`, path: m[2] ?? "/" }); });
    await new Promise<void>((r) => panel.listen(0, "127.0.0.1", r));
    try {
      const at = `http://127.0.0.1:${(panel.address() as AddressInfo).port}${site}`;
      const home = await fetch(at);
      assert.match(await home.text(), /<head><script>[\s\S]*hello/);
      // Opened on its own the page would be the panel's origin, cookie and all: the sandbox header keeps it a stranger.
      assert.match(home.headers.get("content-security-policy") ?? "", /^sandbox (?!.*allow-same-origin)/);
      assert.equal(home.headers.get("set-cookie"), null);
      // Regression caught: what the user marked in the page was not saved.
      const saved = await fetch(`${at}api/mark?c=1`, { method: "POST", headers: { origin: "null" } });
      assert.deepEqual([saved.status, saved.headers.get("access-control-allow-origin"), readFileSync(join(dir, "saved.txt"), "utf8")], [200, "*", "/api/mark?c=1"]);
      const events = (await fetch(`${at}events`)).body?.getReader();
      assert.equal(new TextDecoder().decode((await events?.read())?.value), "data: 1\n\n");
      await events?.cancel();
      assert.deepEqual(await (await fetch(`${at}reach`, { headers: { cookie: "panel=tok" } })).json(), { secret: "no", outside: "no", token: "none", cookie: "none" });

      // A restart of rhobot: the server ends with the old process and is back under the same key; a page left open waits for it.
      await first.stopping();
      await assert.rejects(fetch(`http://127.0.0.1:${port}/`), "it ended with its host");
      servers = make();
      const waiting = fetch(at);
      await servers.recover();
      assert.equal((await waiting).status, 200);
      assert.equal(await servers.stop("ct_1"), true);
      await assert.rejects(fetch(`http://127.0.0.1:${port}/`), "stopped for good");
      assert.equal((await fetch(at)).status, 404);
    } finally {
      panel.closeAllConnections();
      panel.close();
    }
  }
  passed = true;
} finally {
  for (const d of all) await d.stop("ct_1");
  await finish(passed);
}
