import { createSignal } from "solid-js";

/** Where the app lives; every app path is BASE + the view path ("/", "/threads/x", "/status"). */
export const BASE: string = "";

export const post = (url: string, body: unknown) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

export async function getJson<T>(url: string): Promise<T | undefined> {
  try {
    const res = await fetch(url);
    return res.ok ? ((await res.json()) as T) : undefined;
  } catch {
    return undefined;
  }
}

/** Asks every mounted view to poll now (after a send, an answer, an archive). */
export const refresh = () => void dispatchEvent(new Event("rhobot:refresh"));

/** Runs load now, every ms after, and on refresh(), until the returned stop. */
export function every(ms: number, load: () => unknown): () => void {
  const run = () => void load();
  run();
  const timer = setInterval(run, ms);
  addEventListener("rhobot:refresh", run);
  return () => {
    clearInterval(timer);
    removeEventListener("rhobot:refresh", run);
  };
}

const strip = (p: string) => (p === BASE ? "/" : BASE !== "" && p.startsWith(`${BASE}/`) ? p.slice(BASE.length) : p);
/** View paths the app draws itself; any other link is left to the browser. */
export const VIEW = /^\/(?:threads\/[A-Za-z0-9_-]+|status|settings|journal|storybook|news)?$/;
export const href = (view: string) => (view === "/" ? BASE || "/" : BASE + view);
export const viewOf = (url: URL) => strip(url.pathname);

const [route, setRoute] = createSignal(strip(location.pathname));
export { route };

export function navigate(view: string) {
  if (view === strip(location.pathname)) return;
  history.pushState(null, "", href(view));
  setRoute(view);
}
addEventListener("popstate", () => setRoute(strip(location.pathname)));
