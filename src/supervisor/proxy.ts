import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export type Proxy = {
  /** The port actually bound. */
  port: number;
  /** Where requests go; undefined holds them until a target is set. */
  setTarget: (port: number | undefined) => void;
  target: () => number | undefined;
  close: () => Promise<void>;
};

export type ProxyOptions = { port: number; holdMs?: number; host?: string };

/**
 * A plain reverse proxy in front of the active child's panel. With no target (handover gap, crash restart) a request waits
 * and is forwarded once a target is set; after holdMs without one it gets a 503.
 */
export async function startProxy(options: ProxyOptions): Promise<Proxy> {
  const holdMs = options.holdMs ?? 30_000;
  const host = options.host ?? "127.0.0.1";
  let target: number | undefined;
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

  const forward = (req: IncomingMessage, res: ServerResponse, port: number) => {
    // The panel rejects any Host but its own address, so the client's Host is replaced.
    const upstream = httpRequest({ host, port, method: req.method, path: req.url, headers: { ...req.headers, host: `${host}:${port}` } }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    });
    upstream.on("error", () => {
      if (res.headersSent) return void res.destroy();
      res.writeHead(502, { "content-type": "text/plain" }).end("bad gateway");
    });
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  };

  const server: Server = createServer((req, res) => {
    // The panel's DNS-rebinding check sees only the proxy's rewritten Host, so the client's own Host is checked here.
    const clientHost = req.headers.host;
    if (clientHost !== `127.0.0.1:${bound}` && clientHost !== `localhost:${bound}`) {
      return void res.writeHead(403, { "content-type": "text/plain" }).end("bad host");
    }
    // Buffering is not needed: the request body stays paused until it is piped to the upstream.
    req.pause();
    void await_().then((port) => {
      if (port === undefined) return void res.writeHead(503, { "content-type": "text/plain", "retry-after": "5" }).end("rhobot is restarting");
      req.resume();
      forward(req, res, port);
    });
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
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}
