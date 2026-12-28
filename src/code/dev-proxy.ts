/** How the panel passes on the pages of a dev server (dev-server.ts starts and stops those). */
import { request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import { SITE_PAGE_SCRIPT } from "../panel/site-bridge.ts";

export const DEV_PATH = /^\/api\/dev\/([0-9a-f]{32})(\/.*)$/;

/** Runs first in every page passed on. */
const devScript = (base: string): string => `<script>(${SITE_PAGE_SCRIPT})(${JSON.stringify(base)})</script>`;

/** A page of the server as the panel passes it on. */
export function devPage(html: string, base: string): string {
  const rebased = html.replace(/(\s(?:src|href|action)=)(["'])\/(?!\/)/gi, (_, name: string, quote: string) => `${name}${quote}${base}`)
    // Fonts and pictures named in its styles, and in a script's new FontFace(name, 'url("/x")').
    .replace(/\burl\((["']?)\/(?!\/)/g, (_, quote: string) => `url(${quote}${base}`);
  const at = /<head[^>]*>/i.exec(rebased) ?? /<!doctype[^>]*>/i.exec(rebased);
  const cut = at === null ? 0 : at.index + at[0].length;
  return rebased.slice(0, cut) + devScript(base) + rebased.slice(cut);
}

/**
 * Passes one request on to the dev server at port. The page must not act as the panel: every answer carries a CSP sandbox, so
 * even opened on its own it has an opaque origin, without the panel's cookie. Such a page is a stranger to its own server too,
 * so the answers allow any origin; the unguessable key in the path is what lets a request in. No cookie goes either way.
 */
export function forwardDev(req: IncomingMessage, res: ServerResponse, o: { port: number; base: string; path: string; waitMs?: number }): void {
  const cors: OutgoingHttpHeaders = { "Access-Control-Allow-Origin": "*", "Content-Security-Policy": "sandbox allow-scripts allow-forms allow-modals allow-downloads", "Referrer-Policy": "no-referrer" };
  if (req.method === "OPTIONS") return void res.writeHead(204, { ...cors, "Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, PATCH, DELETE", "Access-Control-Allow-Headers": "content-type" }).end();
  const { cookie: _c, authorization: _a, origin, referer: _r, connection: _n, ...headers } = req.headers;
  const own = `127.0.0.1:${o.port}`;
  const read = req.method === "GET" || req.method === "HEAD";
  const until = Date.now() + (o.waitMs ?? 20_000);
  const send = () => {
    if (res.destroyed) return;
    const up = httpRequest({ host: "127.0.0.1", port: o.port, method: req.method, path: o.path, headers: { ...headers, host: own, "accept-encoding": "identity", ...(origin === undefined ? {} : { origin: `http://${own}` }) } }, (answer) => {
      const { "set-cookie": _s, connection: _k, ...rest } = answer.headers;
      const status = answer.statusCode ?? 500;
      if (typeof rest.location === "string") rest.location = rest.location.replace(`http://${own}/`, "/").replace(/^\/(?!\/)/, o.base);
      answer.on("error", () => res.destroy());
      if (!/^text\/html\b/i.test(rest["content-type"] ?? "") || req.method === "HEAD") {
        res.writeHead(status, { ...rest, ...cors });
        return void answer.pipe(res);
      }
      const chunks: Buffer[] = [];
      answer.on("data", (c: Buffer) => chunks.push(c));
      answer.on("end", () => {
        const body = Buffer.from(devPage(Buffer.concat(chunks).toString("utf8"), o.base));
        const { "transfer-encoding": _t, etag: _e, ...plain } = rest;
        res.writeHead(status, { ...plain, ...cors, "content-length": body.length }).end(body);
      });
    });
    up.on("error", (error: NodeJS.ErrnoException) => {
      if (res.headersSent) return void res.destroy();
      // It starts again with rhobot: a page left open waits for it, since an EventSource answered with an error never asks again.
      if (read && error.code === "ECONNREFUSED" && Date.now() < until) return void setTimeout(send, 50);
      res.writeHead(503, { "content-type": "text/plain; charset=utf-8", ...cors }).end("개발 서버가 응답하지 않아");
    });
    res.on("close", () => up.destroy());
    if (read) up.end();
    else req.pipe(up);
  };
  send();
}
