import { createEffect, createSignal, For, onSettled, Show } from "solid-js";
import { pickSource, type WorkEntry, type WorkLog, type WorkSource } from "../work.ts";
import { followWork, getJson, live, on, route } from "./api.ts";
import { Fold, reuse } from "./messages.tsx";
import { type Follow, followEnd } from "./scroll.ts";

const KEY = "rhobot.work";
const [workOpen, setOpen] = createSignal(localStorage.getItem(KEY) === "1");
export { workOpen };
/** Opens or closes the work pane; it stays as it was left across reloads. */
export function showWork(open: boolean) {
  if (open) localStorage.setItem(KEY, "1");
  else localStorage.removeItem(KEY);
  document.body.classList.toggle("work-open", open);
  setOpen(open);
}
document.body.classList.toggle("work-open", localStorage.getItem(KEY) === "1");

const PAGE = 120;
const clock = (at: string) => new Date(at).toLocaleTimeString("ko-KR", { timeZone: "Asia/Seoul", hour: "numeric", minute: "2-digit" });
const threadOnScreen = () => /^\/threads\/([^/]+)$/.exec(route())?.[1];

function Entry(props: { entry: WorkEntry }) {
  const turn = () => (props.entry.kind === "turn" ? props.entry : undefined);
  const call = () => (props.entry.kind === "call" ? props.entry : undefined);
  return (
    <>
      <Show when={turn()}>{(t) => <p class="wk-turn">── {clock(t().at)} {t().text}</p>}</Show>
      <Show when={call()}>
        {(c) => (
          <div class={{ "wk-call": true, failed: c().failed === true }}>
            <Show
              when={c().cmd}
              fallback={<p class="wk-line"><b>{c().verb}</b> <Show when={c().target}><span>{c().target}</span></Show><Show when={c().pending}><i class="wk-cursor" /></Show></p>}
            >
              {(cmd) => <p class="wk-line" title={c().verb}><b class="ps" aria-hidden="true">❯ </b>{cmd()}<Show when={c().pending}><i class="wk-cursor" /></Show></p>}
            </Show>
            <Show when={c().diff}>
              {(d) => <div class="wk-out"><For each={d().split("\n")} keyed={false}>{(l) => <div class={l().startsWith("+") ? "add" : l().startsWith("-") ? "del" : ""}>{l()}</div>}</For></div>}
            </Show>
            <Show when={c().out}>{(o) => <div class="wk-out">{c().failed ? "✗ " : ""}{o()}</div>}</Show>
            <Show when={c().rest}>
              {(r) => <Fold class="wk-rest" head={`${r().split("\n").length}줄 더${c().cut ? " (뒤는 잘림)" : ""}`}><div class="wk-out">{r()}</div></Fold>}
            </Show>
            <Show when={c().shot}>{(s) => <img class="shot" loading="lazy" alt="화면 사진" src={s()} />}</Show>
          </div>
        )}
      </Show>
    </>
  );
}

/**
 * The work pane beside the chat: a tab per thing rhobot works on, and its calls as a terminal that keeps growing. It
 * follows the running work by itself until a tab is picked; "따라가기" goes back to following. While the shown thread has
 * a browser tab open, the panel's live browser window (BROWSER_SCRIPT) docks into #work-browser.
 */
export function WorkPane() {
  const [sources, setSources] = createSignal<readonly WorkSource[]>([]);
  const [current, setCurrent] = createSignal<string | undefined>(undefined);
  const [pinned, setPinned] = createSignal(false);
  const [log, setLog] = createSignal<WorkLog | undefined>(undefined);
  const [away, setAway] = createSignal(false);
  let box!: HTMLDivElement;
  let rows!: HTMLDivElement;
  let follow: Follow | undefined;
  let kick: (() => void) | undefined;
  // What is on screen, as last set (a signal reads back its old value until the next flush).
  let list: readonly WorkSource[] = [];
  let now: string | undefined;
  let pin = false;
  let shown: WorkLog | undefined;
  let count = PAGE;
  let gone = false;

  const source = () => sources().find((s) => s.id === current());
  const choose = (id: string | undefined) => {
    if (id === now) return;
    now = id;
    count = PAGE;
    shown = undefined;
    setLog(undefined);
    setCurrent(id);
    followWork(id ?? "");
    follow?.toEnd();
    kick?.();
  };
  const repick = () => {
    if (pin && list.some((s) => s.id === now)) return;
    pin = false;
    setPinned(false);
    choose(pickSource(list, now, threadOnScreen()));
  };
  const setPin = (on: boolean, id?: string) => {
    pin = on;
    setPinned(on);
    if (id === undefined) repick();
    else choose(id);
  };
  const load = async (before?: () => void) => {
    const id = now;
    if (id === undefined) return;
    const v = await getJson<WorkLog>(`/api/work?id=${encodeURIComponent(id)}&n=${count}`);
    if (!v || gone || id !== now) return;
    v.entries = reuse(shown?.entries ?? [], v.entries);
    shown = v;
    before?.();
    setLog(v);
  };
  const older = () => {
    count += PAGE;
    // Kept in place just before the older rows go on top.
    return load(() => follow?.hold());
  };

  createEffect(route, () => repick());
  // The docked browser window belongs to the thread shown here: the script looks again when that changes.
  createEffect(() => (source()?.kind === "thread" ? source()?.threadId : ""), () => void dispatchEvent(new Event("rhobot:work")));

  onSettled(() => {
    follow = followEnd(box, rows, setAway);
    followWork("");
    const stop = live(() => load(), (run) => ((kick = run), on("work", (d) => {
      const { sources: next, id, stamp } = d as { sources: WorkSource[]; id?: string; stamp?: string };
      // A tab keeps its place while it is listed; new ones come after it.
      const place = new Map(list.map((s, i) => [s.id, i]));
      list = [...next].sort((a, b) => (place.get(a.id) ?? 99) - (place.get(b.id) ?? 99));
      setSources(list);
      // Picked from the server's order (running first, then the latest), not the tabs'.
      if (!pin || !next.some((s) => s.id === now)) {
        pin = false;
        setPinned(false);
        choose(pickSource(next, now, threadOnScreen()));
      }
      if (id !== undefined && id === now && stamp !== shown?.stamp) run();
    })));
    return () => {
      gone = true;
      stop();
      follow?.stop();
      followWork(undefined);
      dispatchEvent(new Event("rhobot:work"));
    };
  });

  const waiting = () => {
    const last = log()?.entries.at(-1);
    return source()?.running === true && !(last?.kind === "call" && last.pending);
  };
  return (
    <aside id="work" aria-label="작업 화면">
      <div class="wk-top">
        <div class="wk-tabs">
          <For each={sources()} keyed={(s: WorkSource) => s.id}>
            {(s) => (
              <button type="button" aria-pressed={s().id === current() ? "true" : "false"} title={s().title} onClick={() => setPin(true, s().id)}>
                <Show when={s().running}><i class="wk-dot" role="img" aria-label="도는 중" /></Show>
                <span>{s().kind === "task" ? "🛠️ " : ""}{s().title}</span>
              </button>
            )}
          </For>
        </div>
        <Show when={pinned()}><button type="button" class="wk-follow" title="도는 일을 저절로 따라간다" onClick={() => setPin(false)}>따라가기</button></Show>
        <button type="button" class="wk-close" title="작업 화면 닫기" aria-label="작업 화면 닫기" onClick={() => showWork(false)}>×</button>
      </div>
      <div id="work-browser" data-thread={source()?.kind === "thread" ? source()?.threadId : ""} />
      <div class="wk-wrap">
        <div class="wk-log" ref={box} tabindex="0" aria-label="작업 기록">
          <div ref={rows}>
            <Show when={(log()?.more ?? 0) > 0}><button type="button" class="wk-older" onClick={() => void older()}>이전 기록 {log()?.more}개</button></Show>
            <For each={log()?.entries ?? []} keyed={(e: WorkEntry) => e.id}>{(e) => <Entry entry={e()} />}</For>
            <Show when={log() !== undefined || sources().length === 0}>
              <p class="wk-line wk-now">
                <Show when={waiting()} fallback={<Show when={source()?.running !== true}><b class="ps" aria-hidden="true">❯ </b><span>{sources().length === 0 ? "아직 한 일이 없어" : "쉬는 중"}</span></Show>}>
                  <span>생각하는 중</span><i class="wk-cursor" />
                </Show>
              </p>
            </Show>
          </div>
        </div>
        <Show when={away()}><button type="button" class="to-end" title="맨 아래로" aria-label="맨 아래로" onClick={() => follow?.toEnd()}>↓</button></Show>
      </div>
    </aside>
  );
}

/** Opens and closes the pane from the right end of the chat's header, the side the pane opens on. The dot says something is running to watch. */
export function WorkToggle(props: { busy: boolean }) {
  return (
    <button type="button" class="wk-toggle" aria-pressed={workOpen() ? "true" : "false"} aria-label="작업 화면" title={workOpen() ? "작업 화면 닫기" : "작업 화면 열기"} onClick={() => showWork(!workOpen())}>
      <Show when={props.busy}><i class="wk-dot" role="img" aria-label="도는 중" /></Show>
      <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 17l6-5-6-5M12 19h8" /></svg>
      <span>작업 화면</span>
    </button>
  );
}
