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

/**
 * Runs load now, every ms after, and on refresh(), until the returned stop.
 * A poll waits for the one before it (a slow server does not pile requests up), a hidden tab does not poll at all,
 * and the tab coming back polls at once.
 */
export function every(ms: number, load: () => unknown): () => void {
  let busy = false;
  let again = false;
  // A timer tick during a poll is dropped; a refresh() during one runs again right after it (it asks for news since the send).
  const run = async (queue = false) => {
    if (busy) return void (again ||= queue);
    busy = true;
    try {
      await load();
    } finally {
      busy = false;
      if (again) {
        again = false;
        void run();
      }
    }
  };
  const tick = () => {
    if (!document.hidden) void run();
  };
  const force = () => void run(true);
  void run();
  const timer = setInterval(tick, ms);
  addEventListener("rhobot:refresh", force);
  document.addEventListener("visibilitychange", tick);
  return () => {
    clearInterval(timer);
    removeEventListener("rhobot:refresh", force);
    document.removeEventListener("visibilitychange", tick);
  };
}

/**
 * The live stream (/api/stream): the server pushes the sidebar and the browser tabs when they change, and a stamp of
 * the thread on screen when its view changes. One connection for the whole app; it follows the route (a thread switch
 * reconnects for the new thread) and closes while the page is hidden.
 */
type Kind = "sidebar" | "tabs" | "thread";
const listeners: Record<Kind, Set<(data: unknown) => void>> = { sidebar: new Set(), tabs: new Set(), thread: new Set() };
const latest: Partial<Record<Kind, unknown>> = {};
let stream: EventSource | null = null;
let streamFor: string | null | undefined;
const threadOf = (view: string) => /^\/threads\/([^/]+)$/.exec(view)?.[1] ?? null;
function syncStream() {
  const want = document.hidden ? undefined : threadOf(strip(location.pathname));
  if (want === streamFor && (stream !== null) === (want !== undefined)) return;
  stream?.close();
  stream = null;
  streamFor = want;
  delete latest.thread;
  if (want === undefined) return;
  const es = new EventSource(`/api/stream${want === null ? "" : `?thread=${encodeURIComponent(want)}`}`);
  for (const kind of Object.keys(listeners) as Kind[]) {
    es.addEventListener(kind, (m) => {
      latest[kind] = JSON.parse((m as MessageEvent<string>).data) as unknown;
      dirty.add(kind);
      if (!frameQueued) {
        frameQueued = true;
        requestAnimationFrame(flush);
      }
    });
  }
  stream = es;
}
/**
 * A burst of pushes (a running turn stamps the thread many times a second) reaches the listeners once per frame with the
 * latest value of each kind, not once per push: throttled to the paint rate rather than to a guessed delay (Nolan Lawson,
 * "High-performance input handling on the web", 2019). The stream closes while the page is hidden, so frames do run.
 */
const dirty = new Set<Kind>();
let frameQueued = false;
function flush() {
  frameQueued = false;
  const kinds = [...dirty];
  dirty.clear();
  for (const kind of kinds) {
    const data = latest[kind];
    if (data === undefined) continue;
    if (kind === "tabs") dispatchEvent(new CustomEvent("rhobot:tabs", { detail: data }));
    for (const f of listeners[kind]) f(data);
  }
}
/** Calls f with each pushed value of kind (and the last one at once, if any), until the returned stop. */
export function on(kind: Kind, f: (data: unknown) => void): () => void {
  listeners[kind].add(f);
  if (latest[kind] !== undefined) f(latest[kind]);
  return () => void listeners[kind].delete(f);
}

/**
 * Runs load now, on every signal subscribe gives it, and on refresh(), until the returned stop.
 * One load at a time: a signal during a load runs it once more right after.
 */
export function live(load: () => unknown, subscribe: (run: () => void) => () => void): () => void {
  let busy = false;
  let again = false;
  const run = async () => {
    if (busy) return void (again = true);
    busy = true;
    try {
      await load();
    } finally {
      busy = false;
      if (again) {
        again = false;
        void run();
      }
    }
  };
  const go = () => void run();
  void run();
  const unsub = subscribe(go);
  addEventListener("rhobot:refresh", go);
  return () => {
    unsub();
    removeEventListener("rhobot:refresh", go);
  };
}

const strip =(p: string) => (p === BASE ? "/" : BASE !== "" && p.startsWith(`${BASE}/`) ? p.slice(BASE.length) : p);
/** View paths the app draws itself; any other link is left to the browser. */
export const VIEW = /^\/(?:threads\/[A-Za-z0-9_-]+|status|settings|journal|storybook|news)?$/;
export const href = (view: string) => (view === "/" ? BASE || "/" : BASE + view);
export const viewOf = (url: URL) => strip(url.pathname);

const [route, setRoute] = createSignal(strip(location.pathname));
export { route };

/**
 * Debug mode: the panel shows every thread (event threads, dispatches, ended ones) and "+ New chat" opens a fresh thread.
 * Off, the user sees only the main conversations: one web chat with its history, like Telegram's and Discord's.
 * It belongs to one tab, not a stored preference: a ?debug=1 link (the sidebar's new-tab button) turns it on for that tab
 * (kept in sessionStorage so the tab's own navigation and reloads keep it), and every other tab stays the plain view.
 */
{
  const q = new URLSearchParams(location.search);
  if (q.get("debug") === "1") {
    sessionStorage.setItem("rhobot.debug", "1");
    q.delete("debug");
    history.replaceState(null, "", location.pathname + (q.size > 0 ? `?${q}` : "") + location.hash);
  }
}
localStorage.removeItem("rhobot.debug");
const debug = () => sessionStorage.getItem("rhobot.debug") === "1";
export { debug };
/** The current page in a new tab with debug mode on. */
export const debugHref = () => `${href(route())}?debug=1`;

export function navigate(view: string) {
  if (view === strip(location.pathname)) return;
  history.pushState(null, "", href(view));
  setRoute(view);
  syncStream();
}
addEventListener("popstate", () => {
  setRoute(strip(location.pathname));
  syncStream();
});
document.addEventListener("visibilitychange", syncStream);
syncStream();
