import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { getJson, href, on, post, refresh } from "./api.ts";
import { type Req, Request } from "./thread.tsx";

/** One of the user's own to-dos (a memory note under todo/). */
export type Mine = { path: string; title: string; description?: string; someday?: boolean };
/** What the to-do views read from the sidebar payload. */
export type TodoData = { todos?: Req[]; mine?: Mine[] };

/** The sidebar payload, kept live: pushed by the server on change, re-read on refresh(). */
function useTodoData() {
  const [data, setData] = createSignal<TodoData>({});
  onSettled(() => {
    const stopPush = on("sidebar", (d) => setData(d as TodoData));
    const read = async () => {
      const d = await getJson<TodoData>("/api/sidebar");
      if (d) setData(d);
    };
    void read();
    addEventListener("rhobot:refresh", read);
    return () => {
      stopPush();
      removeEventListener("rhobot:refresh", read);
    };
  });
  return data;
}

/** How many to-dos ask for the user now (someday wishes excluded): the sidebar link's badge. */
export function todoCount(d: TodoData): number {
  return (d.todos ?? []).length + (d.mine ?? []).filter((m) => !m.someday).length;
}

/**
 * 할 일 as its own page (a dashboard, Todoist's board): the user's own to-dos, the questions threads wait on, and the
 * someday wishes, side by side in columns, so the list has room instead of being squeezed under the thread list.
 */
export function TodoView() {
  const data = useTodoData();
  const now = createMemo(() => (data().mine ?? []).filter((m) => !m.someday));
  const someday = createMemo(() => (data().mine ?? []).filter((m) => m.someday));
  const asks = createMemo(() => data().todos ?? []);
  return (
    <main id="main" class="todo-board">
      <h1>할 일</h1>
      <div class="columns">
        <section class="column todos">
          <h2>
            내가 할 것 <Show when={now().length > 0}><span class="badge">{now().length}</span></Show>
          </h2>
          <Show when={now().length > 0} fallback={<p class="meta">없어.</p>}>
            <For each={now()} keyed={(m: Mine) => m.path}>
              {(m) => <MineItem todo={m()} />}
            </For>
          </Show>
        </section>
        <section class="column todos">
          <h2>
            답할 것 <Show when={asks().length > 0}><span class="badge">{asks().length}</span></Show>
          </h2>
          <Show when={asks().length > 0} fallback={<p class="meta">없어.</p>}>
            <For each={asks()} keyed={(r: Req) => r.id}>
              {(r) => (
                <div class="todo">
                  <Show when={r().threadId}>
                    {(t) => <a class="meta" href={href(`/threads/${encodeURIComponent(t())}`)}>↳ {r().threadTitle ?? t()}</a>}
                  </Show>
                  <Request req={r()} />
                </div>
              )}
            </For>
          </Show>
        </section>
        {/* Todoist's Someday: wishes with no next step yet, in their own column so they never bury what to do now. */}
        <section class="column todos someday">
          <h2>
            언젠가 <Show when={someday().length > 0}><span class="meta">{someday().length}</span></Show>
          </h2>
          <Show when={someday().length > 0} fallback={<p class="meta">없어.</p>}>
            <For each={someday()} keyed={(m: Mine) => m.path}>
              {(m) => <MineItem todo={m()} />}
            </For>
          </Show>
        </section>
      </div>
    </main>
  );
}

/** A to-do of the user's own: its title, the detail on demand, and a button that marks it done (it leaves the list on click). */
function MineItem(props: { todo: Mine }) {
  const [busy, setBusy] = createSignal(false);
  const done = async () => {
    setBusy(true);
    const res = await post("/api/todos/done", { id: props.todo.path });
    if (!res.ok) setBusy(false);
    refresh();
  };
  return (
    <div class="todo" hidden={busy()}>
      <div class="item">
        <Show when={props.todo.description} fallback={<div class="q">{props.todo.title}</div>}>
          {(d) => (
            <details>
              <summary class="q">{props.todo.title}</summary>
              <p class="meta">{d()}</p>
            </details>
          )}
        </Show>
        <button type="button" onClick={done}>했어</button>
      </div>
    </div>
  );
}
