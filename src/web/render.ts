/**
 * A page as a browser shows it, for pages that build their text with JavaScript. Its own headless Chrome, not the browser
 * hub's: no cookies (the hub's is logged in to the panel), and every connection goes through a proxy that refuses this Mac
 * and its network. Request interception would not do: Chrome follows a redirect without asking it again.
 */
import { createServer, request as httpRequest } from "node:http";
import { connect } from "node:net";
import type { Duplex } from "node:stream";
import { openShell, type ShellPage } from "../browser/shell.ts";

export type Rendered = { status: number; finalUrl: string; html: string; text: string };

/** Host → the address to connect to; throws for an address the page may not reach. */
export type AddressOf = (host: string) => Promise<string>;

/** A forward proxy on loopback that connects only where addressOf lets it, to the very address that was checked. */
export async function startGuardProxy(addressOf: AddressOf): Promise<{ url: string; close(): void }> {
  const sockets = new Set<Duplex>();
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "");
      if (url.protocol !== "http:") throw new Error("not http");
      const host = await addressOf(url.hostname);
      const { "proxy-connection": _drop, ...headers } = req.headers;
      const up = httpRequest({ host, port: url.port === "" ? 80 : Number(url.port), method: req.method, path: `${url.pathname}${url.search}`, headers }, (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
      });
      up.on("error", () => res.destroy());
      res.on("close", () => up.destroy());
      req.pipe(up);
    })().catch(() => { res.writeHead(403); res.end(); });
  });
  server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  server.on("connect", (req, client, head) => {
    client.on("error", () => client.destroy());
    void (async () => {
      const at = new URL(`http://${req.url ?? ""}`);
      const up = connect(at.port === "" ? 80 : Number(at.port), await addressOf(at.hostname), () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        up.write(head);
        up.pipe(client);
        client.pipe(up);
      });
      up.on("error", () => client.destroy());
      client.on("close", () => up.destroy());
    })().catch(() => client.end("HTTP/1.1 403 Forbidden\r\n\r\n"));
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const at = server.address();
  if (at === null || typeof at === "string") throw new Error("proxy has no port");
  return { url: `http://127.0.0.1:${at.port}`, close: () => { server.close(); for (const s of sockets) s.destroy(); } };
}

const MAX_CHARS = 5_000_000;
/** Browsers open at once: a batch of blocked pages must not start one Chrome each. */
const SLOTS = 2;
let busy = 0;
const waiting: (() => void)[] = [];

/** How long a page may take to be there, and then to fetch what it is built of. */
const [OPEN_MS, BUILD_MS] = [20_000, 6_000];

/** closed: once it is aborted nobody waits for the answer any more. */
async function readPage(page: ShellPage, url: string, quietMs: number, closed: AbortSignal): Promise<Rendered> {
  const open = new Set<string>();
  let [last, status] = [Date.now(), 0];
  page.on("Network.requestWillBeSent", (r) => { open.add(r["requestId"]); });
  for (const over of ["Network.loadingFinished", "Network.loadingFailed"]) page.on(over, (r) => { open.delete(r["requestId"]); last = Date.now(); });
  page.on("Network.responseReceived", (r) => { if (r["type"] === "Document" && r["frameId"] === page.frame) status = r["response"].status; });
  await Promise.all([page.send("Network.enable"), page.send("Network.setBypassServiceWorker", { bypass: true })]);
  const there = new Promise<void>((resolve) => page.on("Page.domContentEventFired", () => resolve()));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`the page did not open within ${OPEN_MS / 1000}s`)), OPEN_MS); });
  try {
    const { errorText } = await Promise.race([page.send("Page.navigate", { url }), late]);
    if (errorText !== undefined) throw new Error(`${errorText} at ${url}`);
    await Promise.race([there, late]);
  } finally {
    clearTimeout(timer);
  }
  // Built once nothing has been on the wire for a while.
  const until = Date.now() + BUILD_MS;
  while (!closed.aborted && Date.now() < until && (open.size > 0 || Date.now() - last < quietMs)) await new Promise((r) => setTimeout(r, 25));
  for (let again = 0; ; again++) {
    try {
      const got = await page.evaluate(() => ({ finalUrl: location.href, html: (document.doctype ? new XMLSerializer().serializeToString(document.doctype) : "") + document.documentElement.outerHTML, text: document.body?.innerText ?? "" }));
      return { status, finalUrl: got.finalUrl, html: got.html.slice(0, MAX_CHARS), text: got.text.slice(0, MAX_CHARS) };
    } catch (e) {
      // The page went on to another one just then.
      if (closed.aborted || again === 5) throw e;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

/** limitMs: one page's whole time in the browser, so a page that never answers gives its slot back. quietMs: how long nothing may be fetched before the page counts as built. */
export async function renderPage(url: string, addressOf: AddressOf, { limitMs = 40_000, quietMs = 500 } = {}): Promise<Rendered> {
  // A finishing render hands its slot over, so busy stays as it is for the one that waited.
  if (busy >= SLOTS) await new Promise<void>((go) => waiting.push(go));
  else busy++;
  try {
    const proxy = await startGuardProxy(addressOf);
    try {
      const shell = await openShell({ proxy: proxy.url });
      const closed = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // A page whose scripts keep it busy never answers.
        const limit = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`the page did not settle within ${limitMs / 1000}s`)), limitMs); });
        return await Promise.race([shell.newPage({ width: 1280, height: 1600 }).then((page) => readPage(page, url, quietMs, closed.signal)), limit]);
      } finally {
        closed.abort();
        clearTimeout(timer);
        await shell.close();
      }
    } finally {
      proxy.close();
    }
  } finally {
    const next = waiting.shift();
    if (next === undefined) busy--;
    else next();
  }
}
