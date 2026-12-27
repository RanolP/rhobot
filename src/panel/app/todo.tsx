import { createEffect, createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { getJson, href, on, post, refresh, setTodoTopic, tellLine } from "./api.ts";
import { groupAsks } from "../deploy.ts";
import { emptyLine } from "../format.ts";
import type { Req } from "../log-types.ts";
import { type AskGroup, Asked } from "./asks.tsx";
import { formatWhen, isNow, isPast, parseWhen, readWhen, stretches, toTomorrow, wall, whenLabel, whenOrder } from "../../todo/when.ts";

/** One of the user's own to-dos (a memory note under todo/). when: src/todo/when.ts. */
export type Mine = { path: string; title: string; description?: string; someday?: boolean; when?: string };
/** Something on the user's calendar, shown among the to-dos. */
type Timed = { title: string; when: string };
type Row = { key: string; at: number; todo?: Mine; event?: Timed };
/** What the to-do window and the sidebar read from the sidebar payload (live and main: to find the web main conversation). */
export type TodoData = { todos?: Req[]; mine?: Mine[]; events?: Timed[]; live?: { depth: number; node: { id: string; origin: { interface: string } } }[]; main?: string[] };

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
  const [clock, setClock] = createSignal(Date.now());
  onSettled(() => {
    const timer = setInterval(() => setClock(Date.now()), 60_000);
    return () => clearInterval(timer);
  });
  const now = createMemo(() => (data()?.mine ?? []).filter((m) => !m.someday));
  const someday = createMemo(() => (data()?.mine ?? []).filter((m) => m.someday));
  const rows = createMemo((): Row[] => {
    const at = (when: string | undefined) => {
      const w = when === undefined ? undefined : parseWhen(when);
      return w === undefined ? Number.POSITIVE_INFINITY : whenOrder(w);
    };
    const all: Row[] = [...(data()?.events ?? []).map((event) => ({ key: `${event.when} ${event.title}`, at: at(event.when), event })), ...now().map((todo) => ({ key: todo.path, at: at(todo.when), todo }))];
    return all.sort((a, b) => (a.at === b.at ? 0 : a.at - b.at));
  });
  // What its time has come for stands in front by itself, so the rest can be forgotten until then.
  const current = (r: Row) => {
    const w = parseWhen(r.todo?.when ?? r.event?.when ?? "");
    return w !== undefined && isNow(w, wall(clock()));
  };
  const front = createMemo(() => rows().filter(current));
  const rest = createMemo(() => rows().filter((r) => !current(r)));
  const list = (some: () => Row[]) => (
    <For each={some()} keyed={(r: Row) => r.key}>
      {(r) => <Show when={r().todo} fallback={<EventItem event={r().event as Timed} now={clock()} />}>{(m) => <MineItem todo={m()} now={clock()} />}</Show>}
    </For>
  );
  const asks = createMemo(() => groupAsks(data()?.todos ?? []));
  createEffect(() => (data() === undefined ? undefined : `내가 할 것 ${now().length}개 · 답 기다리는 질문 ${asks().length}개`), (line) => tellLine("todo", line));
  return (
    <div class="todo-board">
      <div class="columns">
        <section class="column todos">
          <h2>
            내가 할 것 <Show when={now().length > 0}><span class="badge">{now().length}</span></Show>
          </h2>
          <AddTodo now={clock()} />
          <Show when={rows().length > 0} fallback={<p class="meta">{none()}</p>}>
            <Show when={front().length > 0}>
              <div class="todo-now" role="group" aria-label="지금">
                <h3>지금</h3>
                {list(front)}
              </div>
            </Show>
            {list(rest)}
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
              {(m) => <MineItem todo={m()} now={clock()} />}
            </For>
          </Show>
        </section>
      </div>
    </div>
  );
}

/**
 * The day something falls on, midnight to midnight, the same width on every row so rows compare: solid while it surely is,
 * pale where it may be, fading where nobody knows how long it goes on. The line is now. Nothing for a thing without an hour.
 */
function DayBar(props: { when: string; now: number; calendar?: boolean }) {
  const bar = createMemo(() => {
    const w = parseWhen(props.when);
    const edges = w === undefined ? [] : "at" in w ? [w.at] : [w.from, w.to].filter((e) => e !== undefined);
    if (w === undefined || edges.every((e) => e.day)) return undefined;
    const now = wall(props.now);
    const day = Math.max(Math.floor(now / 1440), Math.floor(edges[0]!.at / 1440)) * 1440;
    const today = now - day >= 0 && now - day < 1440;
    const pct = (at: number) => `${((at - day) / 1440) * 100}%`;
    const parts = stretches(w).flatMap((s) => {
      const from = Math.max(s.from === Number.NEGATIVE_INFINITY && today ? now : s.from, day);
      const to = Math.min(s.to, day + 1440);
      return to > from ? [{ kind: s.kind, left: pct(from), width: `${((to - from) / 1440) * 100}%` }] : [];
    });
    return { parts, now: today ? pct(now) : undefined };
  });
  return (
    <Show when={bar()}>
      {(b) => (
        <div class={props.calendar ? "todo-day cal" : "todo-day"} aria-hidden="true">
          <For each={b().parts}>{(p) => <i class={p.kind} style={{ left: p.left, width: p.width }} />}</For>
          <Show when={b().now}>{(at) => <u style={{ left: at() }} />}</Show>
        </div>
      )}
    </Show>
  );
}

/** A new to-do in one line, its time said as loosely as it is known; what was understood shows while typing. */
function AddTodo(props: { now: number }) {
  const [text, setText] = createSignal("");
  const [failed, setFailed] = createSignal(false);
  const read = createMemo(() => readWhen(text(), props.now));
  const add = async (e: Event) => {
    e.preventDefault();
    const { when, title } = readWhen(text(), Date.now());
    if (title === "") return;
    const res = await post("/api/todos/add", { title, when: when === undefined ? "" : formatWhen(when) }).catch(() => undefined);
    setFailed(!res?.ok);
    if (!res?.ok) return;
    setText("");
    refresh();
  };
  return (
    <form class="todo-add" onSubmit={add}>
      <input type="text" aria-label="할 일 더하기" placeholder="내일 대충 3시쯤 병원" value={text()} onInput={(e) => setText(e.currentTarget.value)} />
      <div class="read" aria-live="polite">
        <Show when={!failed()} fallback="못 넣었어. 다시 Enter를 눌러 줘.">
          <Show when={read().when}>{(w) => <><b>{whenLabel(w(), wall(props.now))}</b> {read().title || "무슨 일인지도 적어 줘"}</>}</Show>
        </Show>
      </div>
    </form>
  );
}

/** When a to-do is; a click lets the user say it again in words, and an empty line takes the time off. */
function WhenOf(props: { todo: Mine; now: number }) {
  const [editing, setEditing] = createSignal(false);
  const [wrong, setWrong] = createSignal(false);
  const when = () => (props.todo.when === undefined ? undefined : parseWhen(props.todo.when));
  const label = () => {
    const w = when();
    return w === undefined ? undefined : whenLabel(w, wall(props.now));
  };
  const save = async (text: string) => {
    const read = text.trim() === "" ? undefined : readWhen(text, Date.now()).when;
    if (text.trim() !== "" && read === undefined) return void setWrong(true);
    const res = await post("/api/todos/when", { id: props.todo.path, when: read === undefined ? "" : formatWhen(read) }).catch(() => undefined);
    setWrong(!res?.ok);
    if (!res?.ok) return;
    setEditing(false);
    refresh();
  };
  return (
    <Show when={editing()} fallback={<button type="button" class={when() ? "when" : "when none"} title="때 고치기" onClick={() => setEditing(true)}>{label() ?? "언제?"}{when() && isPast(when()!, wall(props.now)) ? " · 지났어" : ""}</button>}>
      <form class="todo-when" onSubmit={(e) => { e.preventDefault(); void save((e.currentTarget.elements[0] as HTMLInputElement).value); }}>
        <input type="text" aria-label="언제" placeholder="7시까지, 3시부터 끝은 몰라…" value={label() ?? ""} ref={(el) => queueMicrotask(() => { el.focus(); el.select(); })} onKeyDown={(e) => { if (e.key === "Escape") { setWrong(false); setEditing(false); } }} />
        <Show when={wrong()}><span class="meta">때를 못 읽었어. "내일 5시쯤"처럼 적어 줘.</span></Show>
      </form>
    </Show>
  );
}

function EventItem(props: { event: Timed; now: number }) {
  const label = () => {
    const w = parseWhen(props.event.when);
    return w === undefined ? "" : whenLabel(w, wall(props.now)).replace(/ 중$/, "");
  };
  return (
    <div class="todo" title="캘린더 일정">
      <span class="when">{label()}</span>
      <DayBar when={props.event.when} now={props.now} calendar />
      <div>{props.event.title}</div>
    </div>
  );
}

/**
 * A to-do of the user's own: the title puts it on the next message of the conversation whose canvas this is, the
 * detail sits under it, and a secondary button marks it done (it leaves the list on click).
 */
function MineItem(props: { todo: Mine; now: number }) {
  // Gone by and not done: one click puts it on tomorrow, as loose as it was.
  const later = () => {
    const w = props.todo.when === undefined ? undefined : parseWhen(props.todo.when);
    return w !== undefined && isPast(w, wall(props.now)) ? formatWhen(toTomorrow(w, wall(props.now))) : undefined;
  };
  const move = async (when: string) => {
    await post("/api/todos/when", { id: props.todo.path, when });
    refresh();
  };
  const [busy, setBusy] = createSignal(false);
  const done = async () => {
    setBusy(true);
    const res = await post("/api/todos/done", { id: props.todo.path });
    if (!res.ok) setBusy(false);
    refresh();
  };
  return (
    <div class="todo" hidden={busy()}>
      <Show when={!props.todo.someday && props.todo.when}>
        {(w) => <><WhenOf todo={props.todo} now={props.now} /><DayBar when={w()} now={props.now} /></>}
      </Show>
      <div class="item mine">
        <button type="button" class="talk" title="이 할 일로 대화하기" onClick={() => setTodoTopic({ path: props.todo.path, title: props.todo.title })}>
          <span class="q">{props.todo.title}</span>
          <Show when={props.todo.description}>{(d) => <span class="meta">{d()}</span>}</Show>
        </button>
        <Show when={!props.todo.someday && !props.todo.when}><WhenOf todo={props.todo} now={props.now} /></Show>
        <Show when={!props.todo.someday && !props.todo.when}><button type="button" class="quiet" title="지금 할 일로 앞에 놓기" onClick={() => void move(formatWhen({ from: { at: wall(Date.now()) } }))}>지금</button></Show>
        <Show when={later()}>{(w) => <button type="button" class="quiet" onClick={() => void move(w())}>내일로</button>}</Show>
        <button type="button" class="quiet" onClick={done}>했어</button>
      </div>
    </div>
  );
}
