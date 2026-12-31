import { createSignal } from "solid-js";
import type { Page } from "../window-list.ts";
import { holdsText } from "./drafts.ts";

/** Where the app lives; every app path is BASE + the view path ("/", "/threads/x", "/status"). */
export const BASE: string = "";

export const post = (url: string, body: unknown) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

/**
 * A send that nothing answered (a deploy took the server away, the line dropped) goes out again a few times. The message may
 * have arrived all the same, so it carries its own id each time (the body's id) and rhobot takes it once.
 */
export async function insist(send: () => Promise<Response>): Promise<Response> {
  for (let left = 4; ; left--) {
    const res = await send().catch((error: unknown) => error);
    const lost = !(res instanceof Response) || [502, 503, 504].includes(res.status);
    if (!lost) return res;
    if (left === 0) {
      if (res instanceof Response) return res;
      throw res;
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
}

export async function getJson<T>(url: string): Promise<T | undefined> {
  try {
    const res = await fetch(url);
    return res.ok ? ((await res.json()) as T) : undefined;
  } catch {
    return undefined;
  }
}

/** Asks every mounted view to read again now (after a send, an answer, an archive). */
export const refresh = () => void dispatchEvent(new Event("rhobot:refresh"));

/**
 * The live stream (/api/stream): the server pushes the sidebar and the browser tabs when they change, and a stamp of
 * the thread and of the page on screen when what they show changes. One connection for the whole app; it follows the
 * screen (another thread or page reconnects) and closes while the page is hidden. Every connection starts with the
 * current stamps, so a view reads again after a drop and misses nothing.
 */
type Kind = "sidebar" | "tabs" | "thread" | "scrum" | "work";
const listeners: Record<Kind, Set<(data: unknown) => void>> = { sidebar: new Set(), tabs: new Set(), thread: new Set(), scrum: new Set(), work: new Set() };
const latest: Partial<Record<Kind, unknown>> = {};
let stream: EventSource | null = null;
let streamFor: string | undefined;
/** What the mounted views follow (onPage), by page name; not read from the route, since several can be on screen at once. */
const watched = new Map<string, Set<() => void>>();
/** The source the open work pane shows ("" while it has none yet); undefined: the pane is closed and the stream leaves it out. */
let work: string | undefined;
const threadOf = (view: string) => /^\/threads\/([^/]+)$/.exec(view)?.[1];
function streamUrl(): string {
  const thread = threadOf(strip(location.pathname));
  const pages = [...watched.keys()].sort().map((name) => ["page", name]);
  const query = new URLSearchParams([...(thread === undefined ? [] : [["thread", thread]]), ...pages, ...(work === undefined ? [] : [["work", work]])]).toString();
  return `/api/stream${query === "" ? "" : `?${query}`}`;
}
function syncStream() {
  const want = document.hidden ? undefined : streamUrl();
  if (want === streamFor && (stream !== null) === (want !== undefined)) return;
  stream?.close();
  stream = null;
  streamFor = want;
  delete latest.thread;
  if (want === undefined) return;
  const es = new EventSource(want);
  // The browser reconnects a dropped stream by itself, but gives up on an HTTP error (a tunnel's 502 during a restart).
  es.onerror = () => {
    if (es.readyState !== EventSource.CLOSED) return;
    setTimeout(() => {
      if (stream !== es) return;
      stream = null;
      syncStream();
    }, 5_000);
  };
  for (const kind of Object.keys(listeners) as Kind[]) {
    es.addEventListener(kind, (m) => {
      latest[kind] = JSON.parse((m as MessageEvent<string>).data) as unknown;
      dirty.add(kind);
      queueFrame();
    });
  }
  es.addEventListener("page", (m) => {
    dirtyPages.add((JSON.parse((m as MessageEvent<string>).data) as { name: string }).name);
    queueFrame();
  });
  es.addEventListener("build", (m) => onBuild((JSON.parse((m as MessageEvent<string>).data) as { id: string }).id));
  stream = es;
}
/**
 * Hot reload: the server names the build it serves on every stream connection (a deploy restarts it, the stream
 * reconnects). A build other than the one this page started with reloads the page, but not under the user's typing:
 * while a text field holds a draft the reload waits until focus leaves it, and while a video window is open (player.ts) until it closes.
 */
let bootBuild: string | undefined;
let reloadPending = false;
function tryReload() {
  if (reloadPending && !holdsText(document.activeElement as HTMLElement | null) && document.querySelector(".film-win") === null) location.reload();
}
function onBuild(id: string) {
  bootBuild ??= id;
  if (id === bootBuild) return;
  reloadPending = true;
  tryReload();
}
for (const on of ["focusout", "film-closed"]) addEventListener(on, () => setTimeout(tryReload, 0));
/**
 * A burst of pushes (a running turn stamps the thread many times a second) reaches the listeners once per frame with the
 * latest value of each kind, not once per push: throttled to the paint rate rather than to a guessed delay (Nolan Lawson,
 * "High-performance input handling on the web", 2019). The stream closes while the page is hidden, so frames do run.
 */
const dirty = new Set<Kind>();
const dirtyPages = new Set<string>();
let frameQueued = false;
function queueFrame() {
  if (frameQueued) return;
  frameQueued = true;
  requestAnimationFrame(flush);
}
function flush() {
  frameQueued = false;
  const kinds = [...dirty];
  dirty.clear();
  const pages = [...dirtyPages];
  dirtyPages.clear();
  for (const name of pages) for (const run of watched.get(name) ?? []) run();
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

/** Has the stream follow a page too ("status", "amp/T-…") and calls run whenever what it shows changes, until the returned stop. */
export function onPage(name: string, run: () => void): () => void {
  // Its own function per call, so two views following one page are told apart.
  const mine = () => run();
  const runs = watched.get(name) ?? new Set();
  watched.set(name, runs.add(mine));
  // Left to the end of the task: one view leaving and the next one coming reconnect once.
  queueMicrotask(syncStream);
  return () => {
    runs.delete(mine);
    if (runs.size > 0 || watched.get(name) !== runs) return;
    watched.delete(name);
    queueMicrotask(syncStream);
  };
}

/** Has the stream carry the work pane's sources and a stamp of this one; undefined stops it. */
export function followWork(id: string | undefined) {
  if (work === id) return;
  work = id;
  delete latest.work;
  queueMicrotask(syncStream);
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
export const VIEW = /^\/(?:threads\/[A-Za-z0-9_-]+|status|settings|journal|storybook|news|amp|amp\/T-[A-Za-z0-9-]{1,80}|cc|cc\/rt_[0-9a-f]{12}|todo|scrum|bookmarks|notes|followers|projects)?$/;
const pathOf = (view: string) => (view === "/" ? BASE || "/" : BASE + view);
/**
 * Debug mode: the panel shows every thread (event threads, dispatches, ended ones) and "+ New chat" opens a fresh thread.
 * Off, the user sees only the main conversations: one web chat with its history, like Telegram's and Discord's.
 * It lives in the URL (?debug=1), carried by every in-app link, so a reload keeps it and the bare panel address is always
 * the plain view. (It used to sit in sessionStorage, which a browser keeps when the tab is typed to another address or
 * duplicated, so the plain address could open in debug mode.)
 */
const DEBUG = new URLSearchParams(location.search).get("debug") === "1";
sessionStorage.removeItem("rhobot.debug");
localStorage.removeItem("rhobot.debug");
const debug = () => DEBUG;
export { debug };
export const href = (view: string) => pathOf(view) + (DEBUG ? "?debug=1" : "");
export const viewOf = (url: URL) => strip(url.pathname);

const [route, setRoute] = createSignal(strip(location.pathname));
export { route };

/** The current page in a new tab with debug mode on. */
export const debugHref = () => `${pathOf(route())}?debug=1`;

/** A to-do the user opened a conversation from: the composer shows it and the next message carries it, then it clears. */
export const [todoTopic, setTodoTopic] = createSignal<{ path: string; title: string } | undefined>(undefined);

/**
 * The X bookmark open in the Inbox window (and the part of it dragged over, if any): the composer shows it
 * and each message opens with its link, id and quote, so the thread can read, archive or file it without asking which.
 */
export type BookmarkTopic = { id: string; url: string; author?: string; text: string; quote?: string; kind?: "mail" | "card" | "note" | "slip" };
export const [bookmarkTopic, setBookmarkTopic] = createSignal<BookmarkTopic | undefined>(undefined);

/** The first lines of a message sent with a bookmark attached. */
export const bookmarkLines = (b: BookmarkTopic): string =>
  [b.kind === "slip" ? "↳ 캔버스 쪽지" : b.kind === "note" ? `↳ 노트: ${b.text} (memory ${b.id})` : b.kind === "card" ? `↳ 카드: ${b.text} (memory ${b.id})` : b.kind === "mail" ? `↳ 메일: ${b.author ?? "?"} — ${b.text} (id ${b.id})` : `↳ X 북마크: @${b.author ?? "?"} ${b.url} (id ${b.id})`,...(b.quote ? b.quote.split("\n").map((l) => `> ${l}`) : [])].join("\n");

export function navigate(view: string) {
  if (view === strip(location.pathname)) return;
  history.pushState(null, "", href(view));
  setRoute(view);
  syncStream();
}
/** The address on screen stands for this view: put in its place, with the document it names (its hash) kept. */
export function replaceView(view: string) {
  history.replaceState(null, "", href(view) + location.hash);
  setRoute(view);
  syncStream();
}
/** What each of the panel's screens has open, in a line: what its window says from afar (work.tsx). */
export const [appLines, setAppLines] = createSignal<Partial<Record<Page, string>>>({});
export const tellLine = (page: Page, line: string | undefined) => void setAppLines((all) => ({ ...all, [page]: line }));
/** Opens the window of an app made in the conversation on screen, by its surfaceId; undefined while there is no canvas to have it. */
export const [madeOpener, setMadeOpener] = createSignal<{ open: (id: string) => void } | undefined>(undefined);
addEventListener("popstate", () => {
  setRoute(strip(location.pathname));
  syncStream();
});
document.addEventListener("visibilitychange", syncStream);
syncStream();
