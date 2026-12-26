import { createEffect, createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { getJson, href, on, post, refresh, setTodoTopic, tellLine } from "./api.ts";
import { groupAsks } from "../deploy.ts";
import { emptyLine } from "../format.ts";
import type { Req } from "../log-types.ts";
import { type AskGroup, Asked } from "./asks.tsx";

/** One of the user's own to-dos (a memory note under todo/). */
export type Mine = { path: string; title: string; description?: string; someday?: boolean };
/** What the to-do window and the sidebar read from the sidebar payload (live and main: to find the web main conversation). */
export type TodoData = { todos?: Req[]; mine?: Mine[]; live?: { depth: number; node: { id: string; origin: { interface: string } } }[]; main?: string[] };

/** The web main conversation, or the new chat that starts it. */
export function chatView(d: TodoData): string {
  const id = (d.live ?? []).find((r) => r.depth === 0 && d.main?.includes(r.node.id) && r.node.origin.interface === "WebChat")?.node.id;
  return id === undefined ? "/" : `/threads/${encodeURIComponent(id)}`;
}

/** The sidebar payload, kept live: pushed by the server on change, re-read on refresh(). */
export function useTodoData() {
  const [data, setData] = createSignal<TodoData | undefined>();
  const [failed, setFailed] = createSignal(false);
  onSettled(() => {
    const stopPush = on("sidebar", (d) => setData(d as TodoData));
    const read = async () => {
      const d = await getJson<TodoData>("/api/sidebar");
      setFailed(d === undefined);
      if (d) setData(d);
    };
    void read();
    addEventListener("rhobot:refresh", read);
    return () => {
      stopPush();
      removeEventListener("rhobot:refresh", read);
    };
  });
  return { data, none: () => emptyLine(data() !== undefined, failed(), "없어.") };
}

/** How many to-dos ask for the user now (someday wishes excluded): the sidebar link's badge. */
export function todoCount(d: TodoData): number {
  return groupAsks(d.todos ?? []).length + (d.mine ?? []).filter((m) => !m.someday).length;
}

/**
 * 할 일 (a dashboard, Todoist's board): the user's own to-dos, the questions threads wait on, and the
 * someday wishes, side by side in columns, so the list has room instead of being squeezed under the thread list.
 */
export function TodoView() {
  const { data, none } = useTodoData();
  const now = createMemo(() => (data()?.mine ?? []).filter((m) => !m.someday));
  const someday = createMemo(() => (data()?.mine ?? []).filter((m) => m.someday));
  const asks = createMemo(() => groupAsks(data()?.todos ?? []));
  createEffect(() => (data() === undefined ? undefined : `내가 할 것 ${now().length}개 · 답 기다리는 질문 ${asks().length}개`), (line) => tellLine("todo", line));
  return (
    <div class="todo-board">
      <div class="columns">
        <section class="column todos">
          <h2>
            내가 할 것 <Show when={now().length > 0}><span class="badge">{now().length}</span></Show>
          </h2>
          <Show when={now().length > 0} fallback={<p class="meta">{none()}</p>}>
            <For each={now()} keyed={(m: Mine) => m.path}>
              {(m) => <MineItem todo={m()} />}
            </For>
          </Show>
        </section>
        <section class="column todos">
          <h2>
            답할 것 <Show when={asks().length > 0}><span class="badge">{asks().length}</span></Show>
          </h2>
          <Show when={asks().length > 0} fallback={<p class="meta">{none()}</p>}>
            <For each={asks()} keyed={(g: AskGroup) => g.key}>
              {(g) => (
                <div class="todo">
                  <Show when={g().reqs[0]?.threadId}>
                    {(t) => <a class="meta" href={href(`/threads/${encodeURIComponent(t())}`)}>↳ {g().reqs[0]?.threadTitle ?? t()}</a>}
                  </Show>
                  <Asked group={g()} />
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
          <Show when={someday().length > 0} fallback={<p class="meta">{none()}</p>}>
            <For each={someday()} keyed={(m: Mine) => m.path}>
              {(m) => <MineItem todo={m()} />}
            </For>
          </Show>
        </section>
      </div>
    </div>
  );
}

/**
 * A to-do of the user's own: the title puts it on the next message of the conversation whose canvas this is, the
 * detail sits under it, and a secondary button marks it done (it leaves the list on click).
 */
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
      <div class="item mine">
        <button type="button" class="talk" title="이 할 일로 대화하기" onClick={() => setTodoTopic({ path: props.todo.path, title: props.todo.title })}>
          <span class="q">{props.todo.title}</span>
          <Show when={props.todo.description}>{(d) => <span class="meta">{d()}</span>}</Show>
        </button>
        <button type="button" class="quiet" onClick={done}>했어</button>
      </div>
    </div>
  );
}
