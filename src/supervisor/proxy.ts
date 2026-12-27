import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export type Proxy = {
  /** The port actually bound. */
  port: number;
  /** Where requests go; undefined holds them until a target is set. */
  setTarget: (port: number | undefined) => void;
  target: () => number | undefined;
  /** Where page requests go (the web process); undefined sends them to target like the rest. */
  setWebTarget: (port: number | undefined) => void;
  close: () => Promise<void>;
};

export type ProxyOptions = { port: number; holdMs?: number; host?: string };

/**
 * A request for something the browser draws the panel with (a page, the bundle), not for data or a login: the web process
 * answers it. A GET without a body, so one that finds that process gone can be sent to the main one instead.
 */
export function isPageRequest(method: string | undefined, url: string | undefined): boolean {
  // "//" and the like do not parse: the main process answers them, and the proxy must not throw on them.
  const parsed = method === "GET" ? URL.parse(url ?? "/", "http://127.0.0.1") : null;
  if (parsed === null) return false;
  const { pathname, searchParams } = parsed;
  return pathname !== "/healthz" && !pathname.startsWith("/api/") && !searchParams.has("token") && !searchParams.has("login");
}

/**
 * A plain reverse proxy in front of the active child's panel and the web process that serves its pages. With no target
 * (handover gap, crash restart) a request waits and is forwarded once a target is set; after holdMs without one it gets a
 * 503. Page requests do not wait while a web process runs.
 */
export async function startProxy(options: ProxyOptions): Promise<Proxy> {
  const holdMs = options.holdMs ?? 30_000;
  const host = options.host ?? "127.0.0.1";
  let target: number | undefined;
  let webTarget: number | undefined;
  let bound = options.port;
  const waiting = new Set<(port: number) => void>();

  const await_ = (): Promise<number | undefined> => {
    if (target !== undefined) return Promise.resolve(target);
    return new Promise((resolve) => {
      const timer = setTimeout(() => { waiting.delete(release); resolve(undefined); }, holdMs);
      const release = (port: number) => { clearTimeout(timer); resolve(port); };
      waiting.add(release);
    });
  };

  /** gone: called instead of a 502 when the upstream fails before it answered. */
  const forward = (req: IncomingMessage, res: ServerResponse, port: number, gone?: () => void) => {
    // The panel rejects any Host but its own address, so the client's Host is replaced.
    const upstream = httpRequest({ host, port, method: req.method, path: req.url, headers: { ...req.headers, host: `${host}:${port}` } }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      // An answer cut short (the child replaced by a deploy) is cut for the browser too: pipe alone would leave it open for good.
      up.on("error", () => res.destroy());
      up.pipe(res);
    });
    upstream.on("error", () => {
      if (res.headersSent || res.destroyed) return void res.destroy();
      if (gone !== undefined) return gone();
      res.writeHead(502, { "content-type": "text/plain" }).end("bad gateway");
    });
    res.on("close", () => upstream.destroy());
    if (gone === undefined) req.pipe(upstream);
    else upstream.end();
  };

  const server: Server = createServer((req, res) => {
    // The panel's DNS-rebinding check sees only the proxy's rewritten Host, so the client's own Host is checked here.
    const clientHost = req.headers.host;
    if (clientHost !== `127.0.0.1:${bound}` && clientHost !== `localhost:${bound}`) {
      return void res.writeHead(403, { "content-type": "text/plain" }).end("bad host");
    }
    // Buffering is not needed: the request body stays paused until it is piped to the upstream.
    req.pause();
    const toMain = () =>
      void await_().then((port) => {
        if (port === undefined) return void res.writeHead(503, { "content-type": "text/plain", "retry-after": "5" }).end("rhobot is restarting");
        req.resume();
        forward(req, res, port);
      });
    if (webTarget !== undefined && isPageRequest(req.method, req.url)) forward(req, res, webTarget, toMain);
    else toMain();
  });
  // Upgrades (websocket) are not used by the panel.
  server.on("upgrade", (_req, socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(options.port, host, resolve); });
  const address = server.address();
  if (typeof address === "object" && address) bound = address.port;

  return {
    port: bound,
    target: () => target,
    setTarget: (port) => {
      target = port;
      if (port !== undefined) for (const release of [...waiting]) { waiting.delete(release); release(port); }
    },
    setWebTarget: (port) => void (webTarget = port),
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}
