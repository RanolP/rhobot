import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { appBuildId, appBundle, hlsBundle } from "./bundle.ts";
import { appPage } from "./page.ts";

export const COOKIE = "rhobot_panel";

/**
 * What the browser loads to draw the panel: the one page and its bundle, which need nothing but the files of a release. The
 * web process (web.ts) serves them, so a change to them deploys without touching the main process; the main process serves
 * its own release's copy when no web process runs.
 */

/** Which build these pages are: a page holding another one is out of date and reloads. */
export const pagesBuild = (): Promise<string> => appBuildId(appPage());

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Whether the request carries the panel's cookie. */
export function hasPanelCookie(req: IncomingMessage, token: string): boolean {
  const match = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]*)`).exec(req.headers.cookie ?? "");
  return match?.[1] !== undefined && same(match[1], token);
}

/** The paths the one page is served at. */
const PAGE = /^\/(?:threads\/[A-Za-z0-9_-]+|status|settings|journal|storybook|news|amp|amp\/T-[A-Za-z0-9-]{1,80}|cc|cc\/rt_[0-9a-f]{12}|todo|scrum|bookmarks|notes|followers|projects)?$/;

/**
 * Answers a request without the panel's cookie. A link followed from another site or app (a chat, a login wall's redirect)
 * comes without the Strict cookie even in a signed-in browser, so a page opened that way is first sent on by a page of our
 * own: that load is same-site and carries the cookie. `again` marks the second try, so a signed-out browser stops there.
 */
export function refuse(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const send = (status: number, type: string, body: string) => void res.writeHead(status, { "Content-Type": `${type}; charset=utf-8`, "Cache-Control": "no-store" }).end(body);
  if (req.method !== "GET" || req.headers["sec-fetch-mode"] !== "navigate" || !PAGE.test(url.pathname)) return send(401, "text/plain", "unauthorized");
  if (url.searchParams.has("again")) return send(401, "text/plain", "이 브라우저는 패널에 로그인돼 있지 않아. 텔레그램에서 \"패널 로그인 링크 줘\"라고 하면 로그인 버튼을 보내 줄게.");
  // By script, not a refresh header: it keeps the fragment (/notes#id), which the server never sees. With the origin: a path of //host/status alone would lead to that host.
  send(200, "text/html", '<!doctype html><script>location.replace(location.origin + location.pathname + "?again=1" + location.hash)</script>');
}

/** Answers a page or bundle request of an authorized client; false when the path is neither. */
export async function servePages(req: IncomingMessage, res: ServerResponse, path: string, log: (message: string) => void): Promise<boolean> {
  if (req.method !== "GET") return false;
  const send = (status: number, type: string, body: string) => void res.writeHead(status, { "Content-Type": `${type}; charset=utf-8`, "Cache-Control": "no-store" }).end(body);
  const redirect = (to: string) => void res.writeHead(302, { Location: to, "Cache-Control": "no-store" }).end();
  // The Solid app: one page for every view; it draws the view from the path and fetches its data from /api.
  if (PAGE.test(path)) {
    if (path === "/threads/new") redirect("/");
    else send(200, "text/html", appPage());
    return true;
  }
  // Links to the app's former home under /app keep working.
  if (path === "/app" || path.startsWith("/app/")) return redirect(path.slice(4) || "/"), true;
  if (path !== "/app.js" && path !== "/hls.js") return false;
  const js = await (path === "/app.js" ? appBundle() : hlsBundle()).catch((error: unknown) => {
    log(`panel: ${path} failed to build: ${error instanceof Error ? error.stack : String(error)}`);
    return undefined;
  });
  if (js === undefined) send(500, "text/plain", "the panel app did not build; see the log");
  else send(200, "text/javascript", js);
  return true;
}
