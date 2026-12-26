/**
 * A page as a browser shows it, for pages that build their text with JavaScript. Its own headless Chrome, not the browser
 * hub's: no cookies (the hub's is logged in to the panel), and every connection goes through a proxy that refuses this Mac
 * and its network. Request interception would not do: Chrome follows a redirect without asking it again.
 */
import { existsSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { connect } from "node:net";
import type { Duplex } from "node:stream";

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

/** limitMs: one page's whole time in the browser, so a page that never answers gives its slot back. */
export async function renderPage(url: string, addressOf: AddressOf, limitMs = 40_000): Promise<Rendered> {
  const { CHROME_PATHS } = await import("../browser/hub.ts");
  const executablePath = CHROME_PATHS.find((p) => existsSync(p));
  if (executablePath === undefined) throw new Error("no Chrome installed");
  // A finishing render hands its slot over, so busy stays as it is for the one that waited.
  if (busy >= SLOTS) await new Promise<void>((go) => waiting.push(go));
  else busy++;
  try {
    const proxy = await startGuardProxy(addressOf);
    try {
      const { chromium } = await import("playwright-core");
      const browser = await chromium.launch({ executablePath, headless: true, proxy: { server: proxy.url } });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const read = async (): Promise<Rendered> => {
          const page = await browser.newPage({ viewport: { width: 1280, height: 1600 }, serviceWorkers: "block", acceptDownloads: false });
          const res = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 20_000 });
          await page.waitForLoadState("networkidle", { timeout: 6_000 }).catch(() => {});
          const text = await page.locator("body").innerText({ timeout: 5_000 }).catch(() => "");
          return { status: res?.status() ?? 0, finalUrl: page.url(), html: (await page.content()).slice(0, MAX_CHARS), text: text.slice(0, MAX_CHARS) };
        };
        // page.content() takes no timeout and never answers on a page whose scripts keep it busy.
        return await Promise.race([read(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`the page did not settle within ${limitMs / 1000}s`)), limitMs); })]);
      } finally {
        clearTimeout(timer);
        await browser.close().catch(() => {});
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
