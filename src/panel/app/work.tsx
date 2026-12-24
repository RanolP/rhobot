import { createEffect, createMemo, createSignal, For, onSettled, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { beside, type Cam, center, CHAT_FULL, chatRect, type ChatWindow, type Desk, fitAll, readChat, readDesks, type Rect, reveal, SEAT, type Size, type Spot, stretch, windowHome, withSeat, writeDesk, zoomAt } from "../desk.ts";
import { groupAsks } from "../deploy.ts";
import { pickSource, type WorkApp, type WorkEntry, type WorkLog, type WorkSource } from "../work.ts";
import { followWork, getJson, live, on, route } from "./api.ts";
import { type AskGroup, Asked } from "./asks.tsx";
import { Fold, reuse, Words } from "./messages.tsx";
import { type Follow, followEnd } from "./scroll.ts";
import { ASK_ROOM, WorkAsk } from "./work-ask.tsx";
import { Docs } from "./work-docs.tsx";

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

const APPS: Record<WorkApp, { name: string; icon: string }> = {
  editor: { name: "편집기", icon: "M4 20h4L19 9l-4-4L4 16zM13 7l4 4" },
  terminal: { name: "터미널", icon: "M4 17l6-5-6-5M12 19h8" },
  browser: { name: "브라우저", icon: "M3 5h18v14H3zM3 9.5h18M6.5 7.2h.01" },
  web: { name: "자료 찾기", icon: "M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13M15.5 15.5L21 21" },
  memory: { name: "기억", icon: "M5 4h12a2 2 0 0 1 2 2v14H7a2 2 0 0 1-2-2zM9 8h6M9 12h6" },
  tools: { name: "도구함", icon: "M3 9h18v10H3zM9 9V5h6v4M3 13h18" },
};
const Icon = (props: { d: string }) => (
  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={props.d} /></svg>
);

type CallEntry = Extract<WorkEntry, { kind: "call" }>;
const isCall = (e: WorkEntry): e is CallEntry => e.kind === "call";

/** Each source's desk as the user left it, across reloads. */
const DESKS = "rhobot.desks";
/** The chat window, the same over every desk. Where it would cover the whole canvas it starts closed. */
const CHAT = "rhobot.chat";
const CHAT_ICON = "M4 5h16v11H10l-4 4v-4H4zM8 9h8M8 12h5";
const EDGES = ["n", "e", "s", "w", "ne", "nw", "se", "sw"];

function Entry(props: { entry: CallEntry }) {
  const c = () => props.entry;
  return (
    <div class={{ "wk-call": true, failed: c().failed === true }}>
      <Show
        when={c().cmd}
        fallback={
          <Show
            when={c().app === "editor" && c().find}
            fallback={<p class="wk-line"><b>{c().verb}</b> <Show when={c().target}><span>{c().target}</span></Show><Show when={c().pending}><i class="wk-cursor" /></Show></p>}
          >
            {/* The editor's search box, with what it found below. */}
            {(find) => <p class="wk-find" title={find()}><Icon d={APPS.web.icon} /><span>{find()}</span><Show when={c().pending}><i class="wk-cursor" /></Show></p>}
          </Show>
        }
      >
        {(cmd) => <p class="wk-line" title={c().verb}><b class="ps" aria-hidden="true">❯ </b>{cmd()}<Show when={c().pending}><i class="wk-cursor" /></Show></p>}
      </Show>
      <Show when={c().diff}>
        {(d) => <div class="wk-diff"><For each={d().split("\n")} keyed={false}>{(l) => <div class={l().startsWith("+") ? "add" : l().startsWith("-") ? "del" : ""}>{l()}</div>}</For></div>}
      </Show>
      <Show when={c().out}>{(o) => <div class="wk-out">{c().failed ? "✗ " : ""}{o()}</div>}</Show>
      <Show when={c().rest}>
        {(r) => <Fold class="wk-rest" head={`${r().split("\n").length}줄 더${c().cut ? " (뒤는 잘림)" : ""}`}><div class="wk-out">{r()}</div></Fold>}
      </Show>
      {/* The browser window has its picture on top. */}
      <Show when={c().app !== "browser" && c().shot}>{(s) => <img class="shot" loading="lazy" alt="화면 사진" src={s()} />}</Show>
    </div>
  );
}

/** What was done in one window, growing at its end. */
function Feed(props: { app: WorkApp; entries: readonly CallEntry[]; more: boolean; older: (hold: () => void) => void }) {
  const [away, setAway] = createSignal(false);
  let box!: HTMLDivElement;
  let rows!: HTMLDivElement;
  let follow: Follow | undefined;
  onSettled(() => {
    follow = followEnd(box, rows, setAway);
    return () => follow?.stop();
  });
  return (
    <div class="wk-wrap">
      <div class="wk-body" ref={box} tabindex="0" aria-label={`${APPS[props.app].name} 기록`}>
        <div ref={rows}>
          <Show when={props.more}><button type="button" class="wk-older" onClick={() => props.older(() => follow?.hold())}>이전 기록 더 보기</button></Show>
          <For each={props.entries} keyed={(e: CallEntry) => e.id}>{(e) => <Entry entry={e()} />}</For>
        </div>
      </div>
      <Show when={away()}><button type="button" class="to-end" title="맨 아래로" aria-label="맨 아래로" onClick={() => follow?.toEnd()}>↓</button></Show>
    </div>
  );
}

/** The page rhobot has open: the live tab, which BROWSER_SCRIPT draws into #work-browser, else its last screenshot. */
function Screen(props: { thread: string; shot: string | undefined }) {
  onSettled(() => {
    // The script looks for its place when told, and this one has just come (or gone).
    const tell = () => void dispatchEvent(new Event("rhobot:work"));
    tell();
    return () => queueMicrotask(tell);
  });
  createEffect(() => props.thread, () => void dispatchEvent(new Event("rhobot:work")));
  return (
    <div class="wk-screen">
      <div id="work-browser" data-thread={props.thread} />
      <Show when={props.shot}>{(s) => <img class="shot" alt="마지막으로 찍은 화면" src={s()} />}</Show>
    </div>
  );
}

type Mood = "work" | "think" | "rest";
/** rhobot itself, sitting on the edge of the window it uses. */
function Rhobot(props: { mood: Mood }) {
  return (
    <svg class={`wk-bot ${props.mood}`} viewBox="0 0 72 78" width="72" height="78" aria-hidden="true">
      <g class="legs"><rect x="27" y="60" width="7" height="16" rx="3.5" /><rect x="38" y="60" width="7" height="16" rx="3.5" /></g>
      <path class="line" d="M36 11V5" /><circle class="tip" cx="36" cy="4" r="3" />
      <rect class="ear" x="4" y="22" width="9" height="16" rx="4.5" /><rect class="ear" x="59" y="22" width="9" height="16" rx="4.5" />
      <rect class="skin" x="23" y="45" width="26" height="19" rx="8" />
      <path class="heart" d="M36 59.5c-5-3.4-4.2-7.3-1.9-7.3 1 0 1.6.6 1.9 1.3.3-.7.9-1.3 1.9-1.3 2.300 0 3.1 3.9-1.9 7.3z" />
      <path class="line arm" d="M24 51q-7 3-5.500 10M48 51q7 3 5.500 10" />
      <rect class="skin" x="9" y="10" width="54" height="38" rx="17" /><rect class="face" x="15" y="16" width="42" height="26" rx="12" />
      <ellipse class="blush" cx="22" cy="35.500" rx="3.600" ry="2" /><ellipse class="blush" cx="50" cy="35.500" rx="3.600" ry="2" />
      <Show when={props.mood !== "rest"} fallback={<path class="lids" d="M23 30q4 3.500 8 0M41 30q4 3.500 8 0" />}>
        <g class="eyes"><rect x="24.500" y="23" width="5.500" height="10" rx="2.750" /><rect x="42" y="23" width="5.500" height="10" rx="2.750" /></g>
      </Show>
      <path class="lids" d="M33.500 35.500q2.500 2.200 5 0" />
    </svg>
  );
}

/** What rhobot says beside itself: its last answer and what it waits on the user for, under what it is doing while it works. onTall: its height, as it changes. */
function Say(props: { doing: string | undefined; said: string | undefined; asks: AskGroup[]; onTall: (h: number) => void }) {
  let box!: HTMLDivElement;
  onSettled(() => {
    const sized = new ResizeObserver(() => props.onTall(box.offsetHeight));
    sized.observe(box);
    return () => {
      sized.disconnect();
      props.onTall(0);
    };
  });
  return (
    <div class="wk-talk" ref={box}>
      <Show when={props.doing}>{(d) => <p class="wk-doing">{d()}</p>}</Show>
      <Show when={props.said}>{(t) => <div class="wk-said" tabindex="0" aria-label="rhobot의 답"><Words text={t()} format="telegram" /></div>}</Show>
      <For each={props.asks} keyed={(g: AskGroup) => g.key}>{(g) => <Asked group={g()} />}</For>
    </div>
  );
}

/**
 * The work pane beside the chat: rhobot's desks, one per thing it works on, the chat on screen choosing which. A desk is a canvas to drag and zoom, with
 * a window for each kind of tool used there and rhobot sitting on the one in use. Opening a chat brings its own desk, as
 * the user left it. The camera follows the running work until the user takes hold (the canvas, a window);
 * "따라가기" gives it back.
 * chat: the conversation on screen when it has no page of its own beside it ("": a new one). The canvas then takes the page
 * and the chat (view) is a window over it; closed, the bubble and the box at the canvas's foot carry the talk.
 */
export function WorkPane(props: { chat: string | undefined; view: (id: string) => JSX.Element }) {
  const [sources, setSources] = createSignal<readonly WorkSource[]>([]);
  const [current, setCurrent] = createSignal<string | undefined>(undefined);
  const [pinned, setPinned] = createSignal(false);
  const [log, setLog] = createSignal<WorkLog | undefined>(undefined);
  const [free, setFree] = createSignal(false);
  const [stage, setStage] = createSignal<Size>({ w: 0, h: 0 });
  const [chat, setChat] = createSignal<ChatWindow>(readChat(localStorage.getItem(CHAT)));
  /** The chat window under the pointer, until it is let go. */
  const [drag, setDrag] = createSignal<Rect | undefined>(undefined);
  const chatOn = () => props.chat !== undefined && (chat().open ?? innerWidth >= 900);
  /** The part of the stage the camera works in, clear of the chat window; it moves over when that is let go, not under the drag. */
  const pane = createMemo(() => ({ ...beside(chatOn() ? chatRect(chat().at, stage()) : undefined, stage()), h: Math.max(0, stage().h - ASK_ROOM) }));
  const [view, setView] = createSignal<Cam>({ x: 0, y: 0, k: 1 });
  const [glide, setGlide] = createSignal(false);
  const [spots, setSpots] = createSignal<Desk["spots"]>({});
  const [stack, setStack] = createSignal<readonly WorkApp[]>([]);
  const [tabs, setTabs] = createSignal<readonly { owner?: string }[]>([]);
  let desk!: HTMLDivElement;
  let world!: HTMLDivElement;
  let kick: (() => void) | undefined;
  // What is on screen, as last set (a signal reads back its old value until the next flush).
  let list: readonly WorkSource[] = [];
  let now: string | undefined;
  let pin = false;
  let shown: WorkLog | undefined;
  let count = PAGE;
  let gone = false;
  let cam: Cam = view();
  let gliding = false;
  let put: Desk["spots"] = {};
  /** The user holds the camera. */
  let loose = false;
  let saving: ReturnType<typeof setTimeout> | undefined;
  let order: readonly WorkApp[] = [];
  /** The desk the camera was last set up for: another one starts centered, without a flight across. */
  let seen: string | undefined;

  const source = () => sources().find((s) => s.id === current());
  const thread = () => { const s = source(); return s?.kind === "thread" ? s.threadId : ""; };
  /** Writes the desk down once it has been still for a moment; flush does it now, before another desk comes. */
  const save = () => {
    clearTimeout(saving);
    saving = setTimeout(flush, 300);
  };
  const flush = () => {
    if (saving === undefined) return;
    clearTimeout(saving);
    saving = undefined;
    if (now !== undefined) localStorage.setItem(DESKS, writeDesk(localStorage.getItem(DESKS), now, { spots: put, ...(loose ? { cam } : {}) }));
  };
  const stay = (on: boolean) => {
    pin = on;
    setPinned(on);
  };
  const hold = (on: boolean) => {
    if (loose === on) return;
    loose = on;
    setFree(on);
    save();
  };
  /** Brings a desk as the user left it: its windows where they put them and, if they were holding it, the view they had. */
  const choose = (id: string | undefined) => {
    if (id === now) return;
    flush();
    now = id;
    count = PAGE;
    shown = undefined;
    seen = undefined;
    const left = readDesks(localStorage.getItem(DESKS)).find(([k]) => k === id)?.[1];
    put = left?.spots ?? {};
    setSpots(put);
    order = [];
    setStack(order);
    loose = left?.cam !== undefined;
    setFree(loose);
    stay(loose);
    if (left?.cam) aim(left.cam, false);
    setLog(undefined);
    setCurrent(id);
    followWork(id ?? "");
    kick?.();
  };
  const repick = () => choose(pickSource(list, now, threadOnScreen()));
  const follow = () => {
    hold(false);
    repick();
    hold(false);
    stay(false);
  };
  /** The user moves the desk by hand: it stays theirs, and this desk stays on screen. */
  const take = () => {
    stay(true);
    hold(true);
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
  const older = (hold: () => void) => {
    count += PAGE;
    // Kept in place just before the older rows go on top.
    void load(hold);
  };

  const calls = createMemo(() => (log()?.entries ?? []).filter(isCall));
  const feeds = createMemo(() => {
    const by = new Map<WorkApp, CallEntry[]>();
    for (const c of calls()) by.set(c.app, [...(by.get(c.app) ?? []), c]);
    return by;
  });
  const wins = createMemo(() => {
    const open = thread() !== "" && tabs().some((t) => t.owner === thread());
    return (Object.keys(APPS) as WorkApp[]).filter((a) => feeds().has(a) || (a === "browser" && open));
  });
  /** The window in use: the last call's. */
  const active = createMemo(() => calls().at(-1)?.app);
  const rect = (app: WorkApp): Rect => ({ ...windowHome(app, pane()), ...spots()[app] });
  const doing = (): { mood: Mood; text: string } => {
    const last = calls().at(-1);
    if (source()?.running !== true) return { mood: "rest", text: sources().length === 0 ? "아직 한 일이 없어" : "쉬는 중" };
    return last?.pending ? { mood: "work", text: last.verb } : { mood: "think", text: "생각하는 중" };
  };
  const seat = (): Spot => {
    const app = active();
    if (app === undefined) return { x: 0, y: 0 };
    const r = rect(app);
    return { x: r.x + r.w - 88, y: r.y };
  };
  /** The bubble goes no further left than the window it sits on (or the room the camera keeps without one): a phone shows no more than that. */
  const wide = () => {
    const app = active();
    return Math.min(290, (app === undefined ? 330 : rect(app).w) - 96);
  };
  const hand = (): Spot => {
    const app = active();
    if (app === undefined) return { x: 0, y: 0 };
    const r = rect(app);
    return { x: r.x + r.w * 0.72, y: r.y + r.h - 44 };
  };
  const turn = () => { const t = log()?.entries.findLast((e) => e.kind === "turn"); return t?.kind === "turn" ? t : undefined; };
  /** The conversation this desk belongs to; none for a desk that is not listed (a dispatch's page: words sent there would open a new chat). */
  const talk = () => source()?.threadId;
  /** Whether the chat window shows this desk's own conversation: under a new chat the desk may be another's, whose words and questions are only here. */
  const told = () => chatOn() && props.chat === talk();
  /** Where the box at the canvas's foot keeps its unsent text: with the chat's, unless that chat is open beside the canvas with a box of its own. */
  const draft = () => {
    const t = talk();
    return t !== undefined && props.chat === undefined && threadOnScreen() === t ? `canvas:${t}` : t;
  };
  /** Said from the canvas just now: on the note at once, until the server has heard it (after: the last words it had heard before). */
  const [said, setSaid] = createSignal<{ thread: string; after: string | undefined; at: string; text: string } | undefined>(undefined);
  /** What the note says: the latest of what started the last turn and what the user said last, which may start none. */
  const ask = () => {
    const [s, t, h] = [said(), turn(), log()?.heard];
    if (s !== undefined && s.thread === talk() && s.after === h?.id) return s;
    return h !== undefined && (t === undefined || h.at > t.at) ? h : t;
  };
  const asks = createMemo(() => groupAsks(log()?.asks ?? []));
  /** An answer to what the user said before is old once they have said more, also before the server has heard it. */
  const answer = () => (said() !== undefined && ask() === said() ? undefined : log()?.said?.text);
  const [tall, setTall] = createSignal(0);
  /** How far the bubble stands out above the seat: the camera and the note leave it that room. */
  const over = () => Math.max(0, tall() + 16 - SEAT);
  /** The address of the last page opened, the file last touched: what the window's title says after its name. */
  const about = (app: WorkApp) => feeds().get(app)?.findLast((c) => c.target !== undefined && (app === "editor" || (app === "browser" && /^https?:/.test(c.target))))?.target;

  const aim = (c: Cam, smooth: boolean) => {
    cam = c;
    gliding = smooth;
    setView(c);
    setGlide(smooth);
    if (loose) save();
  };
  /** Takes the canvas where it is seen now, mid-flight included. */
  const catchCam = () => {
    if (!gliding) return;
    const m = new DOMMatrixReadOnly(getComputedStyle(world).transform);
    aim({ x: m.e - pane().x, y: m.f, k: m.a }, false);
  };
  const raise = (...apps: WorkApp[]) => {
    order = [...order.filter((a) => !apps.includes(a)), ...apps];
    setStack(order);
  };
  const goTo = (app: WorkApp) => {
    catchCam();
    take();
    raise(app);
    aim(center(withSeat(rect(app)), pane()), true);
  };
  const zoomBy = (f: number) => {
    catchCam();
    take();
    aim(zoomAt(cam, { x: pane().w / 2, y: pane().h / 2 }, f), true);
  };
  const showAll = () => {
    catchCam();
    take();
    aim(fitAll(wins().map((a) => withSeat(rect(a))), pane()), true);
  };

  // Another chat brings its own desk, over the last one's, held or not; a page without a chat leaves the desk be.
  createEffect(route, () => {
    if (threadOnScreen() !== undefined) repick();
  });
  createEffect(active, (app) => {
    if (app !== undefined) raise(app);
  });
  // "New chat" is asked for to be typed in: its window opens, unless the pane itself has only just opened on one.
  let mounted = false;
  createEffect(() => props.chat, (id) => {
    if (id === "" && mounted) keepChat({ open: true });
    mounted = true;
  });
  // The chat names the tab; with its window closed, its desk does.
  createEffect(() => (props.chat !== undefined && !chatOn() && source()?.kind === "thread" ? source()?.title : undefined), (title) => {
    if (title !== undefined) document.title = `${title} · rhobot`;
  });
  createEffect(
    () => {
      const app = active();
      const r = app === undefined ? { x: -250, y: -SEAT, w: 330, h: 110 } : withSeat(rect(app));
      return { id: log()?.id, size: pane(), free: free(), at: { ...r, y: r.y - over(), h: r.h + over() }, used: [...new Set(calls().map((c) => c.app).reverse())].reverse() };
    },
    ({ id, size, free, at, used }) => {
      if (id === undefined || size.w === 0) return;
      const fresh = seen !== id;
      seen = id;
      if (fresh) raise(...used);
      if (free) return;
      if (fresh) {
        // Around the window in use, leaning towards the ones used just before it.
        return aim(used.reduce((c, a) => reveal(c, withSeat(rect(a)), size), center(at, size)), false);
      }
      catchCam();
      const next = reveal(cam.k === 1 ? cam : center(at, size), at, size);
      if (next !== cam) aim(next, true);
    },
  );

  const at = (e: { clientX: number; clientY: number }): Spot => {
    const r = desk.getBoundingClientRect();
    return { x: e.clientX - r.left - pane().x, y: e.clientY - r.top };
  };
  const keepChat = (change: ChatWindow) => {
    const next = { ...chat(), ...change };
    localStorage.setItem(CHAT, JSON.stringify(next));
    setChat(next);
  };
  // The chat window is dragged by the chat's own header and stretched by its edges.
  let grip: { edge: string | undefined; from: Spot; was: Rect } | undefined;
  const chatDown = (e: PointerEvent & { currentTarget: HTMLElement }) => {
    const t = e.target as Element;
    const edge = t.closest<HTMLElement>("[data-edge]")?.dataset["edge"];
    if (e.button !== 0 || stage().w < CHAT_FULL || (edge === undefined && (!t.closest(".chat>header") || t.closest("a,button,input,select,summary")))) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    grip = { edge, from: { x: e.clientX, y: e.clientY }, was: chatRect(chat().at, stage()) };
  };
  const chatMove = (e: PointerEvent) => {
    if (grip === undefined) return;
    const { edge, from, was } = grip;
    const d = { x: e.clientX - from.x, y: e.clientY - from.y };
    setDrag(edge === undefined ? chatRect({ ...was, x: was.x + d.x, y: was.y + d.y }, stage()) : stretch(was, edge, d, stage()));
  };
  const chatUp = () => {
    grip = undefined;
    const at = drag();
    if (at !== undefined) keepChat({ at });
    setDrag(undefined);
  };
  const chatAt = () => drag() ?? chatRect(chat().at, stage());
  // One pointer drags the canvas, or a window by its title; two pinch.
  const fingers = new Map<number, Spot>();
  let held: { app: WorkApp | undefined; from: Spot; moving: boolean } | undefined;
  const down = (e: PointerEvent) => {
    if (e.button !== 0) return;
    const t = e.target as Element;
    const app = t.closest<HTMLElement>(".wk-win")?.dataset["app"] as WorkApp | undefined;
    if (app !== undefined) raise(app);
    if (t.closest(".wk-talk") || (app !== undefined && !t.closest(".wk-bar"))) return;
    desk.setPointerCapture(e.pointerId);
    fingers.set(e.pointerId, at(e));
    held = { app: fingers.size === 1 ? app : undefined, from: at(e), moving: fingers.size > 1 };
  };
  const move = (e: PointerEvent) => {
    const was = fingers.get(e.pointerId);
    if (was === undefined || held === undefined) return;
    const is = at(e);
    if (!held.moving) {
      // A click is not a drag: following goes on.
      if (Math.hypot(is.x - held.from.x, is.y - held.from.y) < 4) return;
      held.moving = true;
    }
    catchCam();
    take();
    const other = [...fingers].find(([id]) => id !== e.pointerId)?.[1];
    fingers.set(e.pointerId, is);
    if (other !== undefined) {
      const span = (p: Spot) => Math.max(1, Math.hypot(p.x - other.x, p.y - other.y));
      const z = zoomAt(cam, { x: (was.x + other.x) / 2, y: (was.y + other.y) / 2 }, span(is) / span(was));
      aim({ x: z.x + (is.x - was.x) / 2, y: z.y + (is.y - was.y) / 2, k: z.k }, false);
    } else if (held.app !== undefined) {
      const r = { ...windowHome(held.app, pane()), ...put[held.app] };
      put = { ...put, [held.app]: { x: r.x + (is.x - was.x) / cam.k, y: r.y + (is.y - was.y) / cam.k } };
      setSpots(put);
    } else aim({ x: cam.x + is.x - was.x, y: cam.y + is.y - was.y, k: cam.k }, false);
  };
  const up = (e: PointerEvent) => {
    if (!fingers.delete(e.pointerId)) return;
    if (held?.app !== undefined && held.moving) save();
    if (fingers.size === 0) held = undefined;
  };
  const wheel = (e: WheelEvent) => {
    const t = e.target as Element;
    // The live page scrolls itself, and so does a window with more than it shows; the zoom gesture is always the canvas's.
    if (t.closest("#work-browser")) return;
    const zoom = e.ctrlKey || e.metaKey;
    const body = t.closest(".wk-body,.wk-said,.wk-talk .item");
    if (!zoom && body && body.scrollHeight > body.clientHeight) return;
    e.preventDefault();
    catchCam();
    take();
    aim(zoom ? zoomAt(cam, at(e), Math.exp(-Math.max(-30, Math.min(30, e.deltaY)) * 0.01)) : { x: cam.x - e.deltaX, y: cam.y - e.deltaY, k: cam.k }, false);
  };
  const key = (e: KeyboardEvent) => {
    if (e.target !== desk || e.metaKey || e.ctrlKey || e.altKey) return;
    const step = ({ ArrowLeft: [80, 0], ArrowRight: [-80, 0], ArrowUp: [0, 80], ArrowDown: [0, -80] } as Record<string, [number, number]>)[e.key];
    if (step) {
      catchCam();
      take();
      aim({ x: cam.x + step[0], y: cam.y + step[1], k: cam.k }, true);
    } else if (e.key === "+" || e.key === "=") zoomBy(1.25);
    else if (e.key === "-") zoomBy(0.8);
    else if (e.key === "0") showAll();
    else return;
    e.preventDefault();
  };

  onSettled(() => {
    followWork("");
    const sized = new ResizeObserver(() => setStage({ w: desk.clientWidth, h: desk.clientHeight }));
    sized.observe(desk);
    // By hand: a wheel listener that may keep the page from zooming must not be passive.
    desk.addEventListener("wheel", wheel, { passive: false });
    const offTabs = on("tabs", (d) => setTabs(d as { owner?: string }[]));
    const stop = live(() => load(), (run) => ((kick = run), on("work", (d) => {
      const { sources: next, id, stamp } = d as { sources: WorkSource[]; id?: string; stamp?: string };
      list = next;
      setSources(next);
      if (!pin || !next.some((s) => s.id === now)) choose(pickSource(next, now, threadOnScreen()));
      if (id !== undefined && id === now && stamp !== shown?.stamp) run();
    })));
    return () => {
      gone = true;
      flush();
      stop();
      offTabs();
      sized.disconnect();
      desk.removeEventListener("wheel", wheel);
      followWork(undefined);
    };
  });

  return (
    <>
    <aside id="work" aria-label="작업 화면">
      <div class="wk-stage">
      <div
        class={{ "wk-desk": true, glide: glide() }}
        ref={desk}
        tabindex="0"
        role="group"
        aria-label="rhobot의 책상"
        style={{ "--x": `${view().x + pane().x}px`, "--y": `${view().y}px`, "--k": String(view().k) }}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={up}
        onKeyDown={key}
      >
        <div class="wk-world" ref={world}>
          <Show when={ask()}>
            {(t) => {
              const home = () => rect("editor");
              return <p class="wk-note" title={t().text} style={{ transform: `translate(${home().x + 6}px,${home().y - 196 - (active() === "editor" ? over() : 0)}px) rotate(-1.5deg)` }}><time>{clock(t().at)}</time>{t().text}</p>;
            }}
          </Show>
          <For each={wins()}>
            {(app) => (
              <section
                class={{ "wk-win": true, [app]: true, on: app === active() }}
                data-app={app}
                aria-label={APPS[app].name}
                style={{ left: `${rect(app).x}px`, top: `${rect(app).y}px`, width: `${rect(app).w}px`, height: `${rect(app).h}px`, "z-index": String(stack().indexOf(app) + 2), "--wk-screen": `${rect(app).h - 170}px` }}
              >
                <h2 class="wk-bar"><Icon d={APPS[app].icon} /><b>{APPS[app].name}</b><Show when={about(app)}>{(s) => <span title={s()}>{s()}</span>}</Show></h2>
                <Show when={app === "browser"}><Screen thread={thread()} shot={feeds().get(app)?.findLast((c) => c.shot !== undefined)?.shot} /></Show>
                <Show when={app === "memory"} fallback={<Feed app={app} entries={feeds().get(app) ?? []} more={(log()?.more ?? 0) > 0} older={older} />}>
                  <Docs calls={feeds().get(app) ?? []} more={(log()?.more ?? 0) > 0} older={() => older(() => {})} say={Entry} />
                </Show>
              </section>
            )}
          </For>
          <Show when={log() !== undefined || sources().length === 0}>
            <div class="wk-who" style={{ transform: `translate(${seat().x}px,${seat().y - 63}px)`, "--wk-wide": `${wide()}px` }}>
              {/* The chat window already shows its own answer and questions. */}
              <Show when={!told() && (answer() !== undefined || asks().length > 0)} fallback={<span class="wk-say">{doing().text}</span>}>
                <Say doing={doing().mood === "rest" ? undefined : doing().text} said={answer()} asks={asks()} onTall={setTall} />
              </Show>
              <Rhobot mood={doing().mood} />
            </div>
          </Show>
          <Show when={active() !== undefined && doing().mood !== "rest"}>
            <svg class="wk-hand" viewBox="0 0 20 24" width="20" height="24" aria-hidden="true" style={{ transform: `translate(${hand().x}px,${hand().y}px)` }}><path d="M3 2v17l4.500-4 3 7 3.500-1.500-3-6.800H17z" /></svg>
          </Show>
        </div>
      </div>
      {/* Beside the desk, not in it: the canvas moves and zooms under it, and typing never drags the canvas. The chat window has its own. */}
      <Show when={chatOn() ? undefined : draft()} keyed>
        {(d: string) => <WorkAsk thread={talk() ?? ""} draft={d} onSay={(text) => setSaid({ thread: talk() ?? "", after: log()?.heard?.id, at: new Date().toISOString(), text })} onFail={() => setSaid(undefined)} />}
      </Show>
      </div>
      <div class="wk-dock">
        <Show when={props.chat !== undefined}>
          <button type="button" class={{ on: chatOn() }} aria-pressed={chatOn() ? "true" : "false"} title={chatOn() ? "대화 창 닫기" : "대화 창 열기"} aria-label="대화 창" onClick={() => keepChat({ open: !chatOn() })}><Icon d={CHAT_ICON} /></button>
        </Show>
        <For each={wins()}>
          {(app) => <button type="button" class={{ on: app === active() }} title={`${APPS[app].name} 창으로 가기`} aria-label={`${APPS[app].name} 창으로 가기`} onClick={() => goTo(app)}><Icon d={APPS[app].icon} /></button>}
        </For>
        <span class="wk-gap" />
        <Show when={pinned()}><button type="button" class="wk-follow" title="도는 일을 저절로 따라간다" onClick={follow}>따라가기</button></Show>
        <button type="button" class="wk-zoom" title="작게" aria-label="작게" onClick={() => zoomBy(0.8)}>−</button>
        <button type="button" title="창 모두 보기" onClick={showAll}>{Math.round(view().k * 100)}%</button>
        <button type="button" class="wk-zoom" title="크게" aria-label="크게" onClick={() => zoomBy(1.25)}>+</button>
        <button type="button" class="wk-close" title="작업 화면 닫기" aria-label="작업 화면 닫기" onClick={() => showWork(false)}>×</button>
      </div>
    </aside>
    {/* Over the stage but outside #work: the chat keeps its own look, and what it places on the page (the reply bar, the mention list) lands where it should. */}
    <Show when={props.chat !== undefined}>
      <div class="chat-layer">
        <Show when={chatOn()}>
          <div
            class={{ "chat-at": true, full: stage().w < CHAT_FULL }}
            style={{ left: `${chatAt().x}px`, top: `${chatAt().y}px`, width: `${chatAt().w}px`, height: `${chatAt().h}px` }}
            onPointerDown={chatDown}
            onPointerMove={chatMove}
            onPointerUp={chatUp}
            onPointerCancel={chatUp}
          >
            <section class="wk-win chat-win" aria-label="대화">
              <Show when={`/${props.chat ?? ""}`} keyed>{(at: string) => props.view(at.slice(1))}</Show>
              <button type="button" class="chat-close" title="대화 창 닫기" aria-label="대화 창 닫기" onClick={() => keepChat({ open: false })}>×</button>
            </section>
            <For each={EDGES}>{(edge) => <i class={`chat-edge ${edge}`} data-edge={edge} />}</For>
          </div>
        </Show>
      </div>
    </Show>
    </>
  );
}

/** Opens and closes the pane from the right end of the chat's header, the side the pane opens on. The dot says something is running to watch. */
export function WorkToggle(props: { busy: boolean }) {
  return (
    <button type="button" class="wk-toggle" aria-pressed={workOpen() ? "true" : "false"} aria-label="작업 화면" title={workOpen() ? "작업 화면 닫기" : "작업 화면 열기"} onClick={() => showWork(!workOpen())}>
      <Show when={props.busy}><i class="wk-dot" role="img" aria-label="도는 중" /></Show>
      <Icon d="M3 5h18v12H3zM9 21h6" />
      <span>작업 화면</span>
    </button>
  );
}
