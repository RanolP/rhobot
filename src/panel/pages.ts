import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { appBuildId, appBundle } from "./bundle.ts";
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

/** Answers a page or bundle request of an authorized client; false when the path is neither. */
export async function servePages(req: IncomingMessage, res: ServerResponse, path: string, log: (message: string) => void): Promise<boolean> {
  if (req.method !== "GET") return false;
  const send = (status: number, type: string, body: string) => void res.writeHead(status, { "Content-Type": `${type}; charset=utf-8`, "Cache-Control": "no-store" }).end(body);
  const redirect = (to: string) => void res.writeHead(302, { Location: to, "Cache-Control": "no-store" }).end();
  // The Solid app: one page for every view; it draws the view from the path and fetches its data from /api.
  if (/^\/(?:threads\/[A-Za-z0-9_-]+|status|settings|journal|storybook|news|amp|amp\/T-[A-Za-z0-9-]{1,80}|cc|cc\/rt_[0-9a-f]{12}|todo|scrum|bookmarks|notes|followers|projects)?$/.test(path)) {
    if (path === "/threads/new") redirect("/");
    else send(200, "text/html", appPage());
    return true;
  }
  // Links to the app's former home under /app keep working.
  if (path === "/app" || path.startsWith("/app/")) return redirect(path.slice(4) || "/"), true;
  if (path !== "/app.js") return false;
  const js = await appBundle().catch((error: unknown) => {
    log(`panel: app bundle failed: ${error instanceof Error ? error.stack : String(error)}`);
    return undefined;
  });
  if (js === undefined) send(500, "text/plain", "the panel app did not build; see the log");
  else send(200, "text/javascript", js);
  return true;
}
