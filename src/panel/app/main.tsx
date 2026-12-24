import { render } from "@solidjs/web";
import { createMemo, Match, Show, Switch } from "solid-js";
import { navigate, route, VIEW, viewOf } from "./api.ts";
import { InfoView } from "./info.tsx";
import { channelOf, PAGES, Sidebar, widgetOf } from "./sidebar.tsx";
import { ThreadView } from "./thread.tsx";
import { TodoView } from "./todo.tsx";
import { ScrumView } from "./scrum.tsx";
import { BookmarksView } from "./bookmarks.tsx";
import { NotesView } from "./notes.tsx";
import { StorybookView } from "./storybook.tsx";
import { WorkPane, workOpen } from "./work.tsx";
import { installZoom } from "./zoom.ts";

installZoom();

// Every same-origin link to a view (the sidebar, thread links inside the Status page) switches in place.
document.addEventListener("click", (e) => {
  const a = (e.target as Element | null)?.closest?.("a[href]");
  if (!(a instanceof HTMLAnchorElement) || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || a.target === "_blank") return;
  const url = new URL(a.href);
  // A place inside a view (a document of the 노트 tree) is the browser's to go to.
  if (url.origin !== location.origin || url.hash !== "") return;
  const view = viewOf(url);
  if (!VIEW.test(view)) return;
  e.preventDefault();
  navigate(view);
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

function App() {
  const thread = createMemo(() => /^\/threads\/([A-Za-z0-9_-]+)$/.exec(route())?.[1]);
  const page = createMemo(() => /^\/(status|settings|journal|storybook|news|amp|cc)$/.exec(route())?.[1]);
  // An Amp thread is a chat like a rhobot thread: the same view, reading and sending through Amp.
  const amp = createMemo(() => /^\/amp\/(T-[A-Za-z0-9-]{1,80})$/.exec(route())?.[1]);
  // A Claude Code cloud session, the same way through the claude CLI's login.
  const cc = createMemo(() => /^\/cc\/(rt_[0-9a-f]{12})$/.exec(route())?.[1]);
  // A page whose widget a channel declared opens that channel (widget beside its chat).
  const declared = createMemo(() => {
    const p = PAGES.find((x) => x.path === route());
    return p ? channelOf(p.widget) : undefined;
  });
  // With the work pane open, a chat that has the page to itself ("": a new one) becomes a window on the canvas, which then
  // takes the page. There is only ever one ThreadView: closing the window hides it, and its form at the screen's foot goes on.
  const onCanvas = createMemo(() => {
    if (!workOpen()) return undefined;
    if (route() === "/") return "";
    const id = thread();
    return id !== undefined && besideChat(id) === undefined ? id : undefined;
  });
  return (
    <>
      <Sidebar />
      <Show when={onCanvas() === undefined}>
      <Switch fallback={<ThreadView />}>
        <Match when={declared()} keyed>
          {(id: string) => <Channel id={id} />}
        </Match>
        <Match when={route() === "/todo"}>
          <TodoView />
        </Match>
        <Match when={route() === "/scrum"}>
          <ScrumView />
        </Match>
        <Match when={route() === "/bookmarks"}>
          <BookmarksView />
        </Match>
        <Match when={route() === "/notes"}>
          <NotesView />
        </Match>
        <Match when={route() === "/storybook"}>
          <StorybookView />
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
          {(id: string) => <Channel id={id} />}
        </Match>
      </Switch>
      </Show>
      <Show when={workOpen()}><WorkPane chat={onCanvas()} view={(id, canvas) => (id === "" ? <ThreadView canvas={canvas} /> : <ThreadView id={id} canvas={canvas} />)} /></Show>
    </>
  );
}

/** The view a channel draws beside its chat; none for "cards", which names the channel the weekly card news comes to as a message. */
const besideChat = (id: string): string | undefined => { const w = widgetOf(id); return w === "cards" ? undefined : w; };

/**
 * A topic channel: its chat, with the custom view (widget) the channel declared for itself drawn beside it. The scrum board
 * lays out its own chat pane; the other widgets take the left and the chat the right.
 */
function Channel(props: { id: string }) {
  const widget = createMemo(() => besideChat(props.id));
  return (
    <Switch fallback={<ThreadView id={props.id} />}>
      <Match when={widget() === "scrum"}>
        <ScrumView thread={props.id} />
      </Match>
      <Match when={widget()} keyed>
        {(w: string) => (
          <div class={{ "widget-chat": true, wide: w === "notes" }}>
            <div style={{ "min-width": "0", "min-height": "0", overflow: "auto", display: "grid" }}>
              <Switch>
                <Match when={w === "todo"}><TodoView /></Match>
                <Match when={w === "bookmarks"}><BookmarksView /></Match>
                <Match when={w === "notes"}><NotesView /></Match>
                <Match when={w === "storybook"}><StorybookView /></Match>
                <Match when={w === "news" || w === "amp"}><InfoView page={w} /></Match>
              </Switch>
            </div>
            <ThreadView id={props.id} />
          </div>
        )}
      </Match>
    </Switch>
  );
}

render(() => <App />, document.getElementById("root") as HTMLElement);
