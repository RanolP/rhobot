import { render } from "@solidjs/web";
import { createMemo, Match, Switch } from "solid-js";
import { navigate, route, VIEW, viewOf } from "./api.ts";
import { InfoView } from "./info.tsx";
import { Sidebar } from "./sidebar.tsx";
import { ThreadView } from "./thread.tsx";
import { TodoView } from "./todo.tsx";
import { ScrumView } from "./scrum.tsx";
import { BookmarksView } from "./bookmarks.tsx";
import { installZoom } from "./zoom.ts";

installZoom();

// Every same-origin link to a view (the sidebar, thread links inside the Status page) switches in place.
document.addEventListener("click", (e) => {
  const a = (e.target as Element | null)?.closest?.("a[href]");
  if (!(a instanceof HTMLAnchorElement) || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || a.target === "_blank") return;
  const url = new URL(a.href);
  if (url.origin !== location.origin) return;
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
  const page = createMemo(() => /^\/(status|settings|journal|storybook|news)$/.exec(route())?.[1]);
  return (
    <>
      <Sidebar />
      <Switch fallback={<ThreadView />}>
        <Match when={route() === "/todo"}>
          <TodoView />
        </Match>
        <Match when={route() === "/scrum"}>
          <ScrumView />
        </Match>
        <Match when={route() === "/bookmarks"}>
          <BookmarksView />
        </Match>
        <Match when={page()} keyed>
          {(p: string) => <InfoView page={p} />}
        </Match>
        <Match when={thread()} keyed>
          {(id: string) => <ThreadView id={id} />}
        </Match>
      </Switch>
    </>
  );
}

render(() => <App />, document.getElementById("root") as HTMLElement);
