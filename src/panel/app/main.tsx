import { render } from "@solidjs/web";
import { createMemo, Match, Switch } from "solid-js";
import { navigate, route, VIEW, viewOf } from "./api.ts";
import { InfoView } from "./info.tsx";
import { Sidebar } from "./sidebar.tsx";
import { ThreadView } from "./thread.tsx";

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

function App() {
  const thread = createMemo(() => /^\/threads\/([A-Za-z0-9_-]+)$/.exec(route())?.[1]);
  const page = createMemo(() => /^\/(status|settings|journal|storybook|news)$/.exec(route())?.[1]);
  return (
    <>
      <Sidebar />
      <Switch fallback={<ThreadView />}>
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
