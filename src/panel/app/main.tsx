import { render } from "@solidjs/web";
import { createEffect, createMemo, Match, Show, Switch } from "solid-js";
import { isPage, type Page } from "../window-list.ts";
import { getJson, navigate, replaceView, route, VIEW, viewOf } from "./api.ts";
import { PAGES } from "./apps.tsx";
import { DrawerEdge } from "./drawer.tsx";
import { InfoView } from "./info.tsx";
import { installPlayer } from "./player.ts";
import { channelOf, listed, mainView, Sidebar, widgetOf } from "./sidebar.tsx";
import { ThreadView } from "./thread.tsx";
import { openApp, showWork, WorkPane, workOpen } from "./work.tsx";
import { installZoom } from "./zoom.ts";

// The mark of a link's second try (pages.ts refuse): copied along with the address it would refuse the next first try.
if (new URLSearchParams(location.search).has("again")) history.replaceState(history.state, "", location.origin + location.pathname + location.hash);

installZoom();
installPlayer();

const threadIn = (view: string) => /^\/threads\/([A-Za-z0-9_-]+)$/.exec(view)?.[1];
const screenAt = (view: string): Page | undefined => PAGES.find((p) => p.path === view)?.widget;

// Every same-origin link to a view (the sidebar, thread links inside the Status page) switches in place.
document.addEventListener("click", (e) => {
  const a = (e.target as Element | null)?.closest?.("a[href]");
  if (!(a instanceof HTMLAnchorElement) || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || a.target === "_blank") return;
  const url = new URL(a.href);
  if (url.origin !== location.origin) return;
  const view = viewOf(url);
  const screen = screenAt(view);
  // A place inside another view is the browser's to go to.
  if (screen === undefined && (url.hash !== "" || !VIEW.test(view))) return;
  e.preventDefault();
  if (screen === undefined) return navigate(view);
  // One of the panel's screens comes out on the canvas of the conversation on screen; from a page without one, App finds it a conversation.
  if (route() === "/" || threadIn(route()) !== undefined) {
    openApp(screen);
    if (url.hash !== "") location.hash = url.hash;
    return;
  }
  navigate(view);
  if (url.hash !== "") history.replaceState(null, "", location.pathname + location.search + url.hash);
});

// Uncaught errors go to rhobot's log, so a broken view is debugged from there rather than from the user's browser console.
function report(message: string, stack: string | undefined) {
  void fetch("/api/client-error", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message, stack, view: location.pathname }),
    keepalive: true,
  }).catch(() => {});
}
window.addEventListener("error", (e) => report(e.message, e.error instanceof Error ? e.error.stack : `${e.filename}:${e.lineno}:${e.colno}`));
window.addEventListener("unhandledrejection", (e) => {
  const r: unknown = e.reason;
  report(r instanceof Error ? r.message : String(r), r instanceof Error ? r.stack : undefined);
});

/** The conversation a screen's own address opens on: the channel that declared it, for the board the thread its schedule runs in, else the web main conversation. */
async function homeOf(screen: Page): Promise<string> {
  const id = channelOf(screen) ?? (screen === "scrum" ? (await getJson<{ thread: string | null }>("/api/scrum"))?.thread ?? undefined : undefined);
  return id === undefined ? mainView() : `/threads/${encodeURIComponent(id)}`;
}

function App() {
  const thread = createMemo(() => threadIn(route()));
  const page = createMemo(() => /^\/(status|settings|journal|amp|cc)$/.exec(route())?.[1]);
  // An Amp thread is a chat like a rhobot thread: the same view, reading and sending through Amp.
  const amp = createMemo(() => /^\/amp\/(T-[A-Za-z0-9-]{1,80})$/.exec(route())?.[1]);
  // A Claude Code cloud session, the same way through the claude CLI's login.
  const cc = createMemo(() => /^\/cc\/(rt_[0-9a-f]{12})$/.exec(route())?.[1]);
  // A screen's own address is that of a conversation with the screen out on its canvas; which one is known once the list has come.
  const screen = createMemo(() => screenAt(route()));
  const due = createMemo(() => (listed() ? screen() : undefined));
  createEffect(due, (s) => {
    if (s === undefined) return;
    void homeOf(s).then((view) => {
      if (screenAt(viewOf(new URL(location.href))) !== s) return;
      openApp(s);
      replaceView(view);
    });
  });
  // A channel that declared a screen as its own shows it when it is opened, so its canvas is up.
  const own = createMemo(() => { const id = thread(); return id !== undefined && isPage(widgetOf(id)) ? id : undefined; });
  createEffect(own, (id) => {
    if (id !== undefined) showWork(true);
  });
  // With the work pane open, the chat ("": a new one) becomes a window on the canvas, which then takes the page. There is
  // only ever one ThreadView: closing the window hides it, and its form at the screen's foot goes on.
  const onCanvas = createMemo(() => (!workOpen() ? undefined : route() === "/" ? "" : thread()));
  return (
    <>
      <Sidebar />
      <DrawerEdge />
      <Show when={onCanvas() === undefined}>
      <Switch fallback={<ThreadView />}>
        <Match when={screen()}>
          <div class="chat" />
        </Match>
        <Match when={amp()} keyed>
          {(id: string) => <ThreadView amp={id} />}
        </Match>
        <Match when={cc()} keyed>
          {(id: string) => <ThreadView cc={id} />}
        </Match>
        <Match when={page()} keyed>
          {(p: string) => <InfoView page={p} />}
        </Match>
        <Match when={thread()} keyed>
          {(id: string) => <ThreadView id={id} />}
        </Match>
      </Switch>
      </Show>
      <Show when={workOpen()}><WorkPane chat={onCanvas()} view={(id, canvas) => (id === "" ? <ThreadView canvas={canvas} /> : <ThreadView id={id} canvas={canvas} />)} /></Show>
    </>
  );
}

render(() => <App />, document.getElementById("root") as HTMLElement);
