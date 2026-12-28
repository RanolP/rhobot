import { createEffect, createMemo, createSignal, For, onSettled, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { atRest, broughtUp, type ByHand, type Cam, center, CHAT_FULL, chatInSight, type Desk, fitAll, inOrder, LEGIBLE, onDesk, outOfDock, readDesks, readDock, type Rect, reveal, revealBoth, revealChat, scrollOwner, sheetsOut, type Size, type Spot, stretch, windowPlace, writeDesk, zoomAt } from "../desk.ts";
import { groupAsks } from "../deploy.ts";
import { type AppWin, isApp, isPage, isSheet, type Page, type Sheet, type Win, WINDOWS as APPS, WORK_APPS, type WorkApp } from "../window-list.ts";
import { askedFor, callLine, type MadeApp, pickSource, type WorkEntry, type WorkLog, type WorkSource } from "../work.ts";
import { appLines, followWork, getJson, live, on, route, setMadeOpener } from "./api.ts";
import { PAGES } from "./apps.tsx";
import { Ara, type Pose } from "./ara.tsx";
import { type AskGroup, Asked } from "./asks.tsx";
import { Fold, reuse, Surface, Words } from "./messages.tsx";
import { draftOf, onDraft } from "./composer.ts";
import { DrawerToggle } from "./drawer.tsx";
import { type Follow, followEnd } from "./scroll.ts";
import { widgetOf } from "./sidebar.tsx";
import type { OnCanvas } from "./thread.tsx";
import { todoCount, useTodoData } from "./todo.tsx";
import { ASK_ROOM, FORM_ROOM, WorkAsk } from "./work-ask.tsx";
import { Docs } from "./work-docs.tsx";
import { FIND_KEY, type Found, WorkFind } from "./work-find.tsx";
import { Log } from "./work-log.tsx";
import { createSlips } from "./work-slips.tsx";
import { Toolbox } from "./work-tools.tsx";

const KEY = "rhobot.work";
/** Until the user opens ("1") or closes ("0") it, the work pane is open where it has room beside the sidebar (on a narrower page, page.ts lays it over the rest). */
const [workOpen, setOpen] = createSignal(localStorage.getItem(KEY) === "1" || (localStorage.getItem(KEY) === null && matchMedia("(min-width:1001px)").matches));
export { workOpen };
/** Opens or closes the work pane; it stays as it was left across reloads. */
export function showWork(open: boolean) {
  localStorage.setItem(KEY, open ? "1" : "0");
  document.body.classList.toggle("work-open", open);
  setOpen(open);
}
document.body.classList.toggle("work-open", workOpen());
/** One of the panel's screens asked for from outside the canvas (a link, its own address): the canvas brings it out and looks at it once it can. */
const [wanted, setWanted] = createSignal<Page | undefined>(undefined);
export function openApp(page: Page) {
  showWork(true);
  setWanted(page);
}

const PAGE = 120;
const clock = (at: string) => new Date(at).toLocaleTimeString("ko-KR", { timeZone: "Asia/Seoul", hour: "numeric", minute: "2-digit" });
const threadOnScreen = () => /^\/threads\/([^/]+)$/.exec(route())?.[1];

const Icon = (props: { d: string }) => (
  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={props.d} /></svg>
);

type CallEntry = Extract<WorkEntry, { kind: "call" }>;
const isCall = (e: WorkEntry): e is CallEntry => e.kind === "call";

/** Each source's desk as the user left it, across reloads. */
const DESKS = "rhobot.desks";
/** The panel's screens out beside each conversation ("": a new one), and where: apart from the desks, as a conversation has several. */
const SCREENS = "rhobot.screens";
const readScreens = (chat: string): Desk | undefined => readDesks(localStorage.getItem(SCREENS)).find(([k]) => k === chat)?.[1];
const BARE: Desk = { spots: {} };
/** Whether the chat window is open ("1") or closed ("0"), the same on every desk; until the user says, open where it is a window among others. */
const CHAT = "rhobot.chat";
const CHAT_ICON = "M4 5h16v11H10l-4 4v-4H4zM8 9h8M8 12h5";
const MADE_ICON = "M4 5h16v14H4zM4 9.500h16M8 13.500h3M8 16h6";
const SLIP_ICON = "M5 4h14v10l-5 6H5zM14 20v-6h5M8 8h8M8 12h4";
const winOf = (app: MadeApp): AppWin => `ui:${app.id}`;
/** The windows the user keeps in the dock, the same on every desk. */
const DOCKED = "rhobot.dock";
const [dockWins, setDockWins] = createSignal(readDock(localStorage.getItem(DOCKED)));
/** Room the dock takes at the top of the canvas. */
const DOCK_ROOM = 42;
/** Room rhobot, sitting on the form, takes above it; a stage lower than this needs it for its windows, and she is in front of them. */
const ARA_ROOM = 94;
const LOW = 620;
/** Moving the windows: her hand goes to the one she wants, then pulls it (ms; page.ts .wk-desk.arrange takes as long), and leaves them be for a while. */
const GRAB = 300;
const PULL = 560;
const PACE = 2500;
/** A window the pointer moved in this lately (ms) is being read. */
const TOUCH = 3000;
const EDGES = ["n", "e", "s", "w", "ne", "nw", "se", "sw"];
/** The size one of the small windows gets when the user takes it out from among them. */
const READABLE: Size = { w: 420, h: 300 };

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

/** What a window is seen as from afar, where its words are too small to read: its name and the last thing in it, in letters that keep their size on screen. */
const Far = (props: { icon: string; name: string; last: string | undefined }) => (
  <div class="wk-far" aria-hidden="true"><p><Icon d={props.icon} /><b>{props.name}</b></p><Show when={props.last}>{(l) => <p>{l()}</p>}</Show></div>
);
const lastDone = (c: CallEntry | undefined) => (c === undefined ? undefined : callLine(c));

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

/** What rhobot says beside itself: its last answer and what it waits on the user for, under what it is doing while it works. */
function Say(props: { doing: string | undefined; said: string | undefined; asks: AskGroup[] }) {
  return (
    <div class="wk-talk">
      <Show when={props.doing}>{(d) => <p class="wk-doing">{d()}</p>}</Show>
      <Show when={props.said}>{(t) => <div class="wk-said" tabindex="0" aria-label="rhobot의 답"><Words text={t()} format="telegram" /></div>}</Show>
      <For each={props.asks} keyed={(g: AskGroup) => g.key}>{(g) => <Asked group={g()} />}</For>
    </div>
  );
}

/**
 * The work pane: rhobot's desks, one per thing it works on, the chat on screen choosing which. A desk is a canvas to drag and zoom, with
 * a window for each kind of tool used there. rhobot (ara.tsx) sits on the form at its foot, wherever the canvas goes, and works by the windows:
 * she pulls the one in use up beside the chat and makes it big, and has the others small under it (desk.ts workRect). What the user moved, sized or
 * is busy in she leaves alone. Opening a chat brings its own desk, as the user left it. The camera follows the running work until the user takes hold (the canvas, a window);
 * "따라가기" gives it back. The panel's own screens (apps.tsx) are windows too: the user opens them beside
 * any conversation, from the dock or by name (work-find.tsx), and no work moves the view off them. So are the apps rhobot
 * makes in a conversation (show_ui): each is out there from when it is made until the user puts it away.
 * chat: the conversation on screen ("": a new one). The canvas then takes the page
 * and the chat (view) is one of its windows, to read in: what is said is written in its form at the screen's foot, which stays
 * there wherever the canvas goes. With the window closed or out of sight, the bubble says what comes back.
 */
export function WorkPane(props: { chat: string | undefined; view: (id: string, canvas: OnCanvas) => JSX.Element }) {
  const [sources, setSources] = createSignal<readonly WorkSource[]>([]);
  const [current, setCurrent] = createSignal<string | undefined>(undefined);
  const [pinned, setPinned] = createSignal(false);
  const [log, setLog] = createSignal<WorkLog | undefined>(undefined);
  const [free, setFree] = createSignal(false);
  const [stage, setStage] = createSignal<Size>({ w: 0, h: 0 });
  const [chat, setChat] = createSignal(localStorage.getItem(CHAT));
  /** On a phone the chat is no window: it covers the canvas. */
  const full = () => stage().w < CHAT_FULL;
  /** There is a chat to show, and it is known where. It is drawn there also while closed, unseen: its form is in use. */
  const chatHere = createMemo(() => props.chat !== undefined && stage().w > 0);
  const chatOn = () => chatHere() && (chat() === "1" || (chat() !== "0" && !full()));
  /** The chat is a window on the canvas. */
  const docked = createMemo(() => chatOn() && !full());
  /** Where the camera's part of the stage starts: under the dock, which a narrow stage has in the line at its foot. */
  const top = () => (full() ? 0 : DOCK_ROOM);
  /** The part of the stage the camera works in, between the dock and what is written in at its foot, with her on it. */
  const pane = createMemo(() => ({ w: stage().w, h: Math.max(0, stage().h - top() - (props.chat === undefined ? ASK_ROOM : FORM_ROOM) - (stage().h < LOW ? 0 : ARA_ROOM)) }));
  const [view, setView] = createSignal<Cam>({ x: 0, y: 0, k: 1 });
  const [glide, setGlide] = createSignal(false);
  /** Where the view was before all windows were shown (at: the view that shows them), to go back to while nothing has moved since. */
  const [back, setBack] = createSignal<{ at: Cam; cam: Cam; held: boolean; pinned: boolean } | undefined>(undefined);
  const [spots, setSpots] = createSignal<Desk["spots"]>({});
  const [sorted, setSorted] = createSignal<ByHand | undefined>(undefined);
  const [stack, setStack] = createSignal<readonly Win[]>([]);
  const [tabs, setTabs] = createSignal<readonly { owner?: string }[]>([]);
  /** The user is in the middle of writing in something the canvas or the desk moves: an answer in the chat window, a field of one of the screens, or words to the desk beside a page. Nothing but their own hand moves the camera or changes the desk then. */
  const [writing, setWriting] = createSignal(false);
  /** The keyboard is in the chat, its window or its form: the camera follows the work only as far as the chat stays in sight. */
  let talking = false;
  let floor!: HTMLElement;
  let foot!: HTMLDivElement;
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
  let byHand: ByHand | undefined;
  /** The user holds the camera. */
  let loose = false;
  let saving: ReturnType<typeof setTimeout> | undefined;
  let settling: ReturnType<typeof setTimeout> | undefined;
  let layers: readonly Win[] = [];
  /** The tools' windows as rhobot last arranged them, the one in use first; the desk that was for. */
  const [arranged, setArranged] = createSignal<readonly WorkApp[]>([]);
  let arrangedFor: string | undefined;
  /** The window the user asked to see: it stays the big one until they say something new or follow the work again. */
  let picked: { app: WorkApp; at: string | undefined } | undefined;
  /** The window she has her hand on (pull: and moves), and her arm's way to it: see Ara. */
  const [grip, setGrip] = createSignal<{ win: Win; pull: boolean; arm: number } | undefined>(undefined);
  let letGo: ReturnType<typeof setTimeout> | undefined;
  let tending: ReturnType<typeof setTimeout> | undefined;
  let tended = -Infinity;
  /** When the user's pointer last moved in a tool's window. */
  let touched = -Infinity;
  /** The desk the camera was last set up for: another one starts centered, without a flight across. */
  let seen: string | undefined;
  /** The desk that has shown the screens that were out when it came. */
  let greeted: string | undefined;
  /** Said from the canvas just now: on the note at once, until the server has heard it (after: the last words it had heard before). */
  const [said, setSaid] = createSignal<{ thread: string; after: string | undefined; at: string; text: string } | undefined>(undefined);
  /** The screens beside this conversation as last changed here; another conversation's are read as they were left. */
  let laid: { chat: string | undefined; desk: Desk } = { chat: undefined, desk: BARE };
  const [laying, setLaying] = createSignal(laid);
  /** The first message of a new chat takes what was open beside it along to the thread it starts. */
  const screensOf = (by: typeof laid, chat: string | undefined): Desk =>
    chat === undefined ? BARE : by.chat === chat ? by.desk : readScreens(chat) ?? (said()?.thread === "" ? readScreens("") : undefined) ?? BARE;
  /** The apps made in a conversation, as last read; they stay while another of its desks comes, or what is being set in one would go. */
  const [made, setMade] = createSignal<{ chat: string; apps: readonly MadeApp[] } | undefined>(undefined);
  const apps = createMemo(() => { const m = made(); return m !== undefined && m.chat === props.chat ? m.apps : []; });
  /** Until the user says, a channel has the screen it declared out. */
  const pagesOf = (desk: Desk): readonly Sheet[] => {
    const own = props.chat ? widgetOf(props.chat) : undefined;
    return sheetsOut(desk, isPage(own) ? [own] : [], apps().map(winOf));
  };
  const screens = createMemo(() => screensOf(laying(), props.chat));
  const pages = createMemo(() => pagesOf(screens()), { equals: (a, b) => a.join() === b.join() });
  /** Changes them; keep: writes it down too, which a drag does at its end. */
  const lay = (desk: Desk, keep = true) => {
    const chat = props.chat;
    if (chat === undefined) return;
    laid = { chat, desk };
    setLaying(laid);
    if (keep) localStorage.setItem(SCREENS, writeDesk(localStorage.getItem(SCREENS), chat, desk));
  };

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
    if (now !== undefined) localStorage.setItem(DESKS, writeDesk(localStorage.getItem(DESKS), now, { spots: put, ...(byHand ? { hand: byHand } : {}), ...(loose ? { cam } : {}) }));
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
    seen = greeted = undefined;
    setBack(undefined);
    const left = readDesks(localStorage.getItem(DESKS)).find(([k]) => k === id)?.[1];
    put = left?.spots ?? {};
    setSpots(put);
    byHand = left?.hand;
    setSorted(byHand);
    layers = [];
    setStack(layers);
    arrangedFor = picked = undefined;
    setArranged([]);
    clearTimeout(tending);
    tending = undefined;
    clearTimeout(settling);
    release();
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
    greeted = now;
    stay(false);
    picked = undefined;
    tend();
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
    // A desk that is not listed is a conversation's own.
    const chat = list.find((s) => s.id === id)?.threadId ?? id;
    setMade((was) => ({ chat, apps: reuse(was?.chat === chat ? was.apps : [], v.apps ?? []) }));
  };
  const older = (hold: () => void) => {
    count += PAGE;
    // Kept in place just before the older rows go on top.
    void load(hold);
  };

  const calls = createMemo(() => (log()?.entries ?? []).filter(isCall));
  const feeds = createMemo(() => {
    const by = new Map<WorkApp, CallEntry[]>();
    for (const c of calls()) {
      const feed = by.get(c.app);
      if (feed) feed.push(c);
      else by.set(c.app, [c]);
    }
    return by;
  });
  const tabOpen = createMemo(() => thread() !== "" && tabs().some((t) => t.owner === thread()));
  /** The desk's windows; on the canvas are the ones in out(). */
  const wins = createMemo(() => WORK_APPS.filter((a) => feeds().has(a) || (a === "browser" && tabOpen())));
  const placed = createMemo(() => { const h = sorted(); return outOfDock(log(), { spots: spots(), ...(h ? { hand: h } : {}) }, tabOpen()); });
  const out = () => placed().out;
  /** The window rhobot works in: the last one used that is out. */
  const active = createMemo(() => placed().active);
  /** The one it works in, also when the user put that away. */
  const using = () => calls().at(-1)?.app;
  /** The conversation this desk belongs to; none for a desk that is not listed (a dispatch's page: words sent there would open a new chat). */
  const talk = () => source()?.threadId;
  /** rhobot's columns, of the windows that are out; not beside another conversation, whose screens these are not. */
  const columnsWith = (pages: readonly Sheet[]) => (props.chat !== undefined && props.chat !== talk() ? [] : (log()?.layout?.columns ?? []))
    .map((c) => ({ ...c, windows: c.windows.filter((w) => w === "chat" || (isSheet(w) ? pages.includes(w) : out().has(w))) }))
    .filter((c) => c.windows.length > 0);
  const columns = createMemo(() => columnsWith(pages()));
  /** The apps by when they were last used, the latest first. */
  const recent = createMemo(() => [...new Set(calls().map((c) => c.app).reverse())]);
  /** The windows that are hers to arrange, as she has them: not one the user moved, nor one in a layout of its own. */
  const order = createMemo(() => {
    const fixed = new Set<Win>(columns().flatMap((c) => c.windows));
    const last = recent();
    return inOrder(arranged(), [...last, ...[...out()].filter((a) => !last.includes(a))].filter((a) => out().has(a) && spots()[a] === undefined && !fixed.has(a)));
  }, { equals: (a, b) => a.join() === b.join() });
  const rect = (win: Win): Rect => ({ ...windowPlace(win, pane(), pages(), columns(), order()), ...(isSheet(win) ? screens() : { spots: spots() }).spots[win] });
  /** Where she arranges them: the big one and the ones under it. */
  const bench = (): Rect => {
    const [first, second] = order();
    const big = first === undefined ? windowPlace("editor", pane(), pages(), columns()) : rect(first);
    const small = second === undefined ? undefined : rect(second);
    return small === undefined ? big : { ...big, h: small.y + small.h - big.y };
  };
  /** Open and where it can be read; otherwise the bubble stands in for it. */
  const chatSeen = createMemo(() => chatOn() && (full() || chatInSight(rect("chat"), view(), pane())));
  const doing = (): { mood: Mood; text: string } => {
    const last = calls().at(-1);
    if (source()?.running !== true) return { mood: "rest", text: sources().length === 0 ? "아직 한 일이 없어" : "쉬는 중" };
    return last?.pending ? { mood: "work", text: last.verb } : { mood: "think", text: "생각하는 중" };
  };
  const pose = (): Pose => {
    if (grip() !== undefined) return "move";
    const { mood } = doing();
    return mood === "rest" && asks().length > 0 ? "ask" : mood;
  };
  const { data: todos } = useTodoData();
  /** What waits for the user in every conversation, told while she rests; 0 where the to-do window cannot be opened. */
  const waiting = (): number => {
    const d = todos();
    return d === undefined || props.chat === undefined || pose() !== "rest" ? 0 : todoCount(d);
  };
  /** A window is moved and sized by its lower right corner. */
  const corner = (r: Rect): Spot => ({ x: r.x + r.w - 9, y: r.y + r.h - 10 });
  /** Her hand on the canvas: at a corner to move a window, else at work in the one in use. */
  const hand = (): Spot | undefined => {
    const g = grip();
    if (g !== undefined) return corner(rect(g.win));
    const app = active();
    if (app === undefined || doing().mood === "rest") return undefined;
    const r = rect(app);
    return { x: r.x + r.w * 0.72, y: r.y + r.h - 44 };
  };
  const release = () => {
    clearTimeout(letGo);
    setGrip(undefined);
  };
  const grab = (win: Win, pull: boolean, ms: number) => {
    const her = floor.querySelector(".wk-bot")?.getBoundingClientRect();
    const box = desk.getBoundingClientRect();
    const to = corner(rect(win));
    // From her shoulders to that corner, both on the screen; 0 is straight down, less than 0 to the left.
    const [dx, dy] = her === undefined ? [-1, -1] : [box.left + to.x * cam.k + cam.x - (her.left + her.width / 2), box.top + top() + to.y * cam.k + cam.y - (her.top + her.height * 0.57)];
    clearTimeout(letGo);
    setGrip({ win, pull, arm: (Math.atan2(dx, dy) * 180) / Math.PI });
    letGo = setTimeout(() => setGrip(undefined), ms);
  };
  /** The user is in one of the tools' windows: dragging, reading along with the pointer, or with the keyboard or marked words in it. */
  const busyThere = () => {
    const inTool = (n: Node | null | undefined) => (n instanceof Element ? n : n?.parentElement)?.closest(".wk-win:not(.chat-win,.app-win)") != null;
    const sel = getSelection();
    return held !== undefined || performance.now() - touched < TOUCH || inTool(document.activeElement) || (sel !== null && !sel.isCollapsed && inTool(sel.anchorNode));
  };
  /** Sees to it that the window in use is the big one: soon, but no more often than the eye can follow, and only once the user is out of the tools' windows. */
  const tend = () => {
    if (tending !== undefined || gone) return;
    const wants = () => { const app = active(); return picked === undefined && app !== undefined && order().includes(app) && order()[0] !== app ? app : undefined; };
    const look = () => {
      tending = undefined;
      const app = wants();
      if (app === undefined) return;
      if (busyThere()) return void (tending = setTimeout(look, 700));
      grab(app, false, GRAB + PULL);
      tending = setTimeout(() => {
        tending = undefined;
        // The work may have gone on to another window, or the user come to one, while she reached for this one.
        if (wants() !== app || busyThere()) return tend();
        tended = performance.now();
        // Together, or the hand sets off faster than the window it has.
        setGrip((g) => g && { ...g, pull: true });
        setArranged(broughtUp(order(), app));
      }, GRAB);
    };
    tending = setTimeout(look, Math.max(50, tended + PACE - performance.now()));
  };
  /** Whether the chat window shows this desk's own conversation: under a new chat the desk may be another's, whose words and questions are only here. */
  const told = () => chatSeen() && props.chat === talk();
  /** Beside a page the canvas has a box of its own, with its own unsent text: the page may have that chat open. */
  const draft = () => {
    const t = talk();
    return t !== undefined && props.chat === undefined ? `canvas:${t}` : undefined;
  };
  const say = (thread: string, text: string) => setSaid({ thread, after: log()?.heard?.id, at: new Date().toISOString(), text });
  /** What the note says. */
  const ask = () => {
    const s = said();
    return s !== undefined && s.thread === talk() && s.after === log()?.heard?.id ? s : askedFor(log());
  };
  const asks = createMemo(() => groupAsks(log()?.asks ?? []));
  /** An answer to what the user said before is old once they have said more, also before the server has heard it. */
  const answer = () => (said() !== undefined && ask() === said() ? undefined : log()?.said?.text);
  /** The address of the last page opened, the file last touched: what the window's title says after its name. */
  const about = (app: WorkApp) => feeds().get(app)?.findLast((c) => c.target !== undefined && (app === "editor" || (app === "browser" && /^https?:/.test(c.target))))?.target;

  const aim = (c: Cam, smooth: boolean) => {
    cam = c;
    gliding = smooth;
    setView(c);
    setGlide(smooth);
    if (loose) save();
  };
  /** Everything that lies on the canvas. */
  const lying = () => [...wins().filter((a) => out().has(a)).map(rect), ...pages().map(rect), ...(docked() ? [rect("chat")] : []), ...slips.rects()];
  /** Moves the view by the user's hand, as far as the desk goes. */
  const push = (c: Cam, smooth: boolean) => {
    aim(onDesk(c, lying(), pane()), smooth);
    settle();
  };
  /** Once the hand is off and the view has stopped, it goes to what is nearest if it stopped where nothing is. */
  const settle = () => {
    clearTimeout(settling);
    settling = setTimeout(() => {
      if (gone || fingers.size > 0) return;
      const to = atRest(cam, lying(), pane());
      if (to !== cam) aim(to, true);
    }, 200);
  };
  /** Takes the canvas where it is seen now, mid-flight included. */
  const catchCam = () => {
    if (!gliding) return;
    const m = new DOMMatrixReadOnly(getComputedStyle(world).transform);
    aim({ x: m.e, y: m.f - top(), k: m.a }, false);
  };
  /** Takes a window out of the dock or puts it back; put away it gives up the place it was moved to. */
  const dockWin = (app: WorkApp, isOut: boolean) => {
    const at = log()?.heard?.id ?? "";
    byHand = { at, out: { ...(byHand?.at === at ? byHand.out : {}), [app]: isOut } };
    setSorted(byHand);
    if (!isOut) {
      const { [app]: _, ...rest } = put;
      put = rest;
      setSpots(put);
    }
    save();
  };
  const raise = (...wins: Win[]) => {
    layers = [...layers.filter((a) => !wins.includes(a)), ...wins];
    setStack(layers);
  };
  const openChat = (open: boolean) => {
    localStorage.setItem(CHAT, open ? "1" : "0");
    setChat(open ? "1" : "0");
  };
  /** Takes a sheet out beside the others, or puts it away: then it gives up its place, and what was open in it is off the next message. */
  const layPage = (page: Sheet, isOut: boolean) => {
    const desk = screensOf(laid, props.chat);
    const others = pagesOf(desk).filter((p) => p !== page);
    const { [page]: at, ...spots } = desk.spots;
    const away = (desk.away ?? []).filter((a) => a !== page);
    lay({ ...desk, spots: isOut && at ? { ...spots, [page]: at } : spots, pages: isOut ? [...others, page] : others, away: isApp(page) && !isOut ? [...away, page] : away });
  };
  /** Shows a window with the chat beside it, where both fit. */
  const lookAt = (r: Rect, smooth: boolean) => aim(docked() ? revealBoth(center(r, pane()), rect("chat"), r, pane()) : center(r, pane()), smooth);
  const goTo = (win: Win) => {
    if (isSheet(win)) {
      if (chatOn() && full()) openChat(false);
      const desk = () => screensOf(laid, props.chat);
      if (!pagesOf(desk()).includes(win)) layPage(win, true);
      catchCam();
      take();
      raise(win);
      // Its place among the others as they are now, which rect tells only from the next flush on.
      return lookAt({ ...windowPlace(win, pane(), pagesOf(desk()), columnsWith(pagesOf(desk()))), ...desk().spots[win] }, true);
    }
    // Just opened, it is brought in sight below; over the whole canvas it makes way for the window asked for.
    if (win === "chat" && !docked()) return openChat(true);
    catchCam();
    take();
    raise(win);
    if (win === "chat") return aim(revealChat(center(rect(win), pane()), rect(win), pane()), true);
    if (chatOn() && full()) openChat(false);
    if (!out().has(win)) dockWin(win, true);
    // Hers to arrange, it becomes the big one. As with the sheets, rect tells that only from the next flush on.
    const others = order().filter((a) => a !== win);
    const hers = put[win] === undefined && !columns().some((c) => c.windows.includes(win));
    if (hers) {
      picked = { app: win, at: log()?.heard?.id };
      setArranged([win, ...others]);
    }
    lookAt(hers ? windowPlace(win, pane(), pages(), columns(), [win, ...others]) : rect(win), true);
  };
  const zoomBy = (f: number) => {
    catchCam();
    take();
    push(zoomAt(cam, { x: pane().w / 2, y: pane().h / 2 }, f), true);
  };
  /** All windows at once; asked again before anything has moved, back to where the view was. */
  const showAll = () => {
    const from = back();
    if (from !== undefined && cam === from.at) {
      setBack(undefined);
      aim(from.cam, true);
      // Held or following as it was, and still this desk.
      hold(from.held);
      stay(from.pinned);
      return;
    }
    const [held, pinned] = [loose, pin];
    catchCam();
    const was = cam;
    take();
    aim(fitAll(lying(), pane()), true);
    setBack({ at: cam, cam: was, held, pinned });
  };
  /** On a phone the open chat takes the whole canvas, and there is no room for her over its words. */
  const covered = () => chatOn() && full();
  /** How many answers it waits for when what it asks is nowhere on screen: another conversation's chat covers the bubble. */
  const unseen = () => (covered() && !told() ? asks().length : 0);

  // Another chat brings its own desk, over the last one's, held or not; a page without a chat leaves the desk be.
  createEffect(route, () => {
    if (threadOnScreen() !== undefined) repick();
  });
  createEffect(active, (app) => {
    // An answer being written stays on top of what the work opens.
    if (app !== undefined) raise(app, ...(writing() ? (["chat"] as const) : []));
  });
  // A desk comes with its windows arranged; from then on she does it where it is seen.
  createEffect(
    () => ({ id: log()?.id, order: order(), app: active(), heard: log()?.heard?.id }),
    ({ id, order, app, heard }) => {
      if (id === undefined) return;
      if (arrangedFor !== id) {
        arrangedFor = id;
        setArranged(order);
      }
      if (picked !== undefined && (picked.at !== heard || !order.includes(picked.app))) picked = undefined;
      if (app !== order[0]) tend();
    },
  );
  // However another window came to be the big one, it is by her hand.
  createEffect(
    () => ({ id: log()?.id, big: order()[0] }),
    ({ id, big }, was) => {
      if (big !== undefined && was?.big !== undefined && was.id === id && was.big !== big) grab(big, true, PULL + 60);
    },
  );
  // So it is with an app she makes.
  createEffect(
    () => ({ chat: made()?.chat, wins: apps().map(winOf) }),
    ({ chat, wins }, was) => {
      const fresh = was !== undefined && was.chat === chat ? wins.find((w) => !was.wins.includes(w)) : undefined;
      if (fresh !== undefined && pages().includes(fresh)) grab(fresh, false, GRAB + PULL);
    },
  );
  // "New chat" is asked for to be typed in: its window opens, unless the pane itself has only just opened on one.
  let mounted = false;
  createEffect(() => props.chat, (id) => {
    if (id === "" && mounted) openChat(true);
    mounted = true;
    const brought = id && said()?.thread === "" && readScreens(id) === undefined ? readScreens("") : undefined;
    if (brought === undefined) return;
    lay(brought);
    localStorage.setItem(SCREENS, writeDesk(localStorage.getItem(SCREENS), "", BARE));
  });
  // A conversation that is opened is there to be read: its window comes in sight, also on a desk left looking elsewhere. After that the canvas is the user's to move.
  let met: string | undefined;
  let metOn: string | null | undefined = null;
  createEffect(
    () => ({ key: docked() ? `${current() ?? ""} ${props.chat}` : undefined, on: current(), at: rect("chat"), work: bench(), size: pane() }),
    ({ key, on, at, work, size }) => {
      if (key === met) return;
      // Opened again on the desk that is up it is flown to; a desk that has just come starts there.
      const smooth = met === undefined && metOn === on;
      met = key;
      metOn = on;
      if (key === undefined) return;
      talking = true;
      raise("chat");
      if (smooth) catchCam();
      if (!chatInSight(at, cam, size)) aim(revealChat(loose || smooth ? cam : revealBoth(center(work, size), work, at, size), at, size), smooth);
    },
  );
  /** Reads where the keyboard is, and whether something is half written there. */
  const judge = () => {
    const el = document.activeElement;
    // Looking for a window is a step aside: what was being written still is.
    if (el?.closest(".win-find")) return;
    talking = el?.closest(".chat-win,.wk-foot") != null;
    const box = el?.closest(".wk-ask") ? draft() : undefined;
    setWriting(box !== undefined ? draftOf(box) !== "" : el?.matches(":is(.chat-win,.app-body,.slip) :is(input,select,textarea)") === true);
  };
  // What the writing held back (this chat's other desk coming up) happens once it is over.
  let wrote = false;
  createEffect(writing, (on) => {
    if (wrote && !on && !pin) repick();
    wrote = on;
  });
  createEffect(
    () => {
      const app = active();
      const last = pages().at(-1);
      const chat = docked() ? rect("chat") : undefined;
      // One of hers is on its way to the big place, or there. The view goes only to one that stands elsewhere.
      const at = app === undefined ? (chat ?? bench()) : order().includes(app) ? bench() : rect(app);
      return { id: log()?.id, size: pane(), free: free(), still: writing(), at, chat, screen: last === undefined ? undefined : rect(last), used: recent().toReversed().filter((a) => out().has(a)) };
    },
    ({ id, size, free, still, at, chat, screen, used }) => {
      if (id === undefined || size.w === 0 || still) return;
      const fresh = seen !== id;
      seen = id;
      if (fresh) raise(...used, ...(chat ? (["chat"] as const) : []));
      // loose too: a layout taken over in this very flush holds the view already, which free tells only from the next one on.
      if (free || loose) return;
      if (screen !== undefined && greeted !== id) {
        // The user left a screen out here (or the channel is for it): that is what they come to, and work does not take the view off it until they ask to follow it.
        greeted = id;
        if (chat) catchCam();
        take();
        return lookAt(screen, chat !== undefined);
      }
      const watch = (c: Cam): Cam => (chat === undefined ? reveal(c, at, size) : talking ? revealBoth(c, at, chat, size) : revealBoth(c, chat, at, size));
      if (fresh) {
        // The chat may be there already, and is not to jump.
        if (chat) catchCam();
        return aim(watch(center(at, size)), chat !== undefined);
      }
      catchCam();
      const next = watch(cam.k === 1 ? cam : center(at, size));
      if (next !== cam) aim(next, true);
    },
  );
  // A layout of rhobot's is taken over once: its windows come out and give up where the user had them. The view goes along only while nobody holds it.
  createEffect(
    () => ({ layout: log()?.layout, chat: props.chat, own: props.chat === talk(), w: stage().w }),
    ({ layout, chat, own, w }) => {
      if (layout === undefined || chat === undefined || chat === "" || !own || w === 0) return;
      const desk = screensOf(laid, chat);
      if (desk.laid === layout.id) return;
      const named = new Set(layout.columns.flatMap((c) => c.windows));
      const less = (spots: Desk["spots"]) => Object.fromEntries(Object.entries(spots).filter(([win]) => named.size > 0 && !named.has(win as Win)));
      const brought = [...named].filter(isSheet);
      lay({ ...desk, spots: less(desk.spots), pages: [...pagesOf(desk).filter((p) => !named.has(p)), ...brought], away: (desk.away ?? []).filter((a) => !named.has(a)), laid: layout.id });
      put = less(put);
      setSpots(put);
      const at = log()?.heard?.id ?? "";
      const tools = [...named].filter((win): win is WorkApp => win !== "chat" && !isSheet(win));
      if (tools.length > 0) setSorted((byHand = { at, out: { ...(byHand?.at === at ? byHand.out : {}), ...Object.fromEntries(tools.map((app) => [app, true])) } }));
      save();
      const first = brought[0];
      const hers = first ?? tools[0];
      if (hers !== undefined) queueMicrotask(() => grab(hers, false, GRAB + PULL));
      if (loose || writing() || first === undefined) return;
      greeted = now;
      const all = pagesOf(screensOf(laid, chat));
      catchCam();
      take();
      raise(...brought);
      lookAt(windowPlace(first, pane(), all, columnsWith(all)), true);
    },
  );
  // A screen asked for from outside is out at once, and looked at when this conversation's desk has come: that sets the view up first.
  createEffect(
    () => ({ page: wanted(), chat: props.chat, id: log()?.id, w: stage().w }),
    ({ page, chat, id, w }) => {
      if (page === undefined || chat === undefined) return;
      if (!pagesOf(screensOf(laid, chat)).includes(page)) layPage(page, true);
      // As last set: another conversation's desk may just have been let go.
      if (w === 0 || id === undefined || shown === undefined) return;
      setWanted(undefined);
      goTo(page);
    },
  );

  const at = (e: { clientX: number; clientY: number }): Spot => {
    const r = desk.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top - top() };
  };
  const inWorld = (p: Spot): Spot => ({ x: (p.x - cam.x) / cam.k, y: (p.y - cam.y) / cam.k });
  /** One of the small windows under the one in use: seen as from afar, to pick or take out. */
  const small = (win: Win | undefined) => win !== undefined && order().indexOf(win as WorkApp) > 0;
  /** Whether a window is now something to pick, not to read. */
  const pickable = (win: Win | undefined) => cam.k < LEGIBLE || small(win);
  // One pointer drags the canvas, or a window by its title (the chat's is its own header), or stretches a window by an edge; two pinch.
  const fingers = new Map<number, Spot>();
  /** was: the window as it was taken, grab: the point of the canvas it was taken at. */
  let held: { win: Win | undefined; edge: string | undefined; from: Spot; moving: boolean; was?: Rect; grab?: Spot } | undefined;
  /** The pointer last went down on the bare canvas: a double click tells only of the desk, which has the pointer. */
  let bare = false;
  const slips = createSlips({
    chat: () => props.chat,
    stage: () => desk.parentElement as HTMLElement,
    spot: (e) => inWorld(at(e)),
    nameOf: (win) => all().find((w) => w.win === win)?.name ?? "",
    show: (win) => {
      if (!all().some((w) => w.win === win)) return false;
      goTo(win);
      return true;
    },
  });
  const write = (p: Spot) => {
    take();
    slips.write(p);
  };
  const down = (e: PointerEvent) => {
    if (e.button !== 0) return;
    const t = e.target as Element;
    bare = false;
    // What the chat draws elsewhere on the page (its form, the bar over a selection) still tells its events here; a slip moves by itself.
    if (!desk.contains(t) || t.closest(".slip")) return;
    const win = t.closest<HTMLElement>("[data-win]")?.dataset["win"] as Win | undefined;
    bare = win === undefined;
    const edge = t.closest<HTMLElement>("[data-edge]")?.dataset["edge"];
    if (win !== undefined) raise(win);
    // Seen from afar a window is picked or moved whole, by any part of it.
    if (win !== undefined && edge === undefined && (t.closest(".wk-min") || (!pickable(win) && (!t.closest(".wk-bar,.chat-win>.chat>header") || t.closest("a,button,input,select,summary"))))) return;
    desk.setPointerCapture(e.pointerId);
    fingers.set(e.pointerId, at(e));
    held = { win: fingers.size === 1 ? win : undefined, edge, from: at(e), moving: fingers.size > 1 };
  };
  const move = (e: PointerEvent) => {
    // A window that moves under a pointer at rest is not touched.
    if ((e.movementX !== 0 || e.movementY !== 0) && (e.target as Element).closest(".wk-win:not(.chat-win,.app-win,.small)")) touched = performance.now();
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
      push({ x: z.x + (is.x - was.x) / 2, y: z.y + (is.y - was.y) / 2, k: z.k }, false);
    } else if (held.win !== undefined) {
      const { win, edge } = held;
      // Taken from hers, a tool's window keeps the size it had there, a small one enough to be read.
      const r = (held.was ??= small(win) ? { ...rect(win), ...READABLE } : rect(win));
      const from = (held.grab ??= inWorld(held.from));
      const to = inWorld(is);
      const d = { x: to.x - from.x, y: to.y - from.y };
      const desk = isSheet(win) ? screensOf(laid, props.chat) : { spots: put };
      const spots = { ...desk.spots, [win]: edge !== undefined ? stretch(r, edge, d) : { ...(isSheet(win) || win === "chat" ? desk.spots[win] : { w: r.w, h: r.h }), x: r.x + d.x, y: r.y + d.y } };
      if (isSheet(win)) lay({ ...desk, spots }, false);
      else setSpots((put = spots));
    } else push({ x: cam.x + is.x - was.x, y: cam.y + is.y - was.y, k: cam.k }, false);
  };
  const up = (e: PointerEvent) => {
    if (!fingers.delete(e.pointerId)) return;
    if (held?.moving && isSheet(held.win)) lay(screensOf(laid, props.chat));
    else if (held?.win !== undefined && held.moving) save();
    const clicked = e.type === "pointerup" && held?.moving === false && pickable(held.win) ? held.win : undefined;
    if (fingers.size === 0) {
      if (held?.moving) settle();
      held = undefined;
    }
    if (clicked !== undefined) goTo(clicked);
  };
  /** What scrolls under the pointer in place of the canvas: the live page, a screen, or a window with more than it shows that way. */
  const scroller = (t: Element, sideways: boolean): Element | undefined => {
    const live = t.closest("#work-browser,.app-body");
    if (live) return live;
    const body = t.closest(".wk-body,#log,#reqs");
    if (!body) return undefined;
    if (!sideways) return body.scrollHeight > body.clientHeight ? body : undefined;
    for (let el: Element | null = t; el !== null; el = el === body ? null : el.parentElement) if (el.scrollWidth > el.clientWidth && /auto|scroll/.test(getComputedStyle(el).overflowX)) return body;
    return undefined;
  };
  const owner = scrollOwner<Element>();
  const wheel = (e: WheelEvent) => {
    const t = e.target as Element;
    // A dialog opened from the chat is over it all. The zoom gesture is always the canvas's.
    if (t.closest("dialog")) return;
    if (t.closest(".wk-win:not(.chat-win,.app-win,.small)")) touched = performance.now();
    const zoom = e.ctrlKey || e.metaKey;
    if (!zoom && owner(e.timeStamp, () => scroller(t, Math.abs(e.deltaX) > Math.abs(e.deltaY)), (own) => own.contains(t)) !== undefined) return;
    e.preventDefault();
    // The live page listens too.
    e.stopPropagation();
    catchCam();
    take();
    push(zoom ? zoomAt(cam, at(e), Math.exp(-Math.max(-30, Math.min(30, e.deltaY)) * 0.01)) : { x: cam.x - e.deltaX, y: cam.y - e.deltaY, k: cam.k }, false);
  };
  const key = (e: KeyboardEvent) => {
    if (e.target !== desk || e.metaKey || e.ctrlKey || e.altKey) return;
    const step = ({ ArrowLeft: [80, 0], ArrowRight: [-80, 0], ArrowUp: [0, 80], ArrowDown: [0, -80] } as Record<string, [number, number]>)[e.key];
    if (step) {
      catchCam();
      take();
      push({ x: cam.x + step[0], y: cam.y + step[1], k: cam.k }, true);
    } else if (e.key === "+" || e.key === "=") zoomBy(1.25);
    else if (e.key === "-") zoomBy(0.8);
    else if (e.key === "0") showAll();
    else return;
    e.preventDefault();
  };

  onSettled(() => {
    // The chat on screen may have brought its desk already: without its id the stream says nothing of it, and it stands still.
    followWork(now ?? "");
    let wide = 0;
    const sized = new ResizeObserver(() => {
      // The view to go back to was one of the old width; on another it may show nothing.
      if (desk.clientWidth !== wide) setBack(undefined);
      wide = desk.clientWidth;
      setStage({ w: wide, h: desk.clientHeight });
    });
    sized.observe(desk);
    // By hand: a wheel listener that may keep the page from zooming must not be passive.
    desk.addEventListener("wheel", wheel, { passive: false, capture: true });
    // The place left by one box and taken by the next are told in one go; a window that only loses the focus to another program keeps its active element.
    const refocus = () => queueMicrotask(judge);
    floor.addEventListener("focusin", refocus);
    floor.addEventListener("focusout", refocus);
    setMadeOpener({ open: (id) => goTo(`ui:${id}`) });
    const offDrafts = onDraft(judge);
    const offTabs = on("tabs", (d) => setTabs(d as { owner?: string }[]));
    const stop = live(() => load(), (run) => ((kick = run), on("work", (d) => {
      const { sources: next, id, stamp } = d as { sources: WorkSource[]; id?: string; stamp?: string };
      list = next;
      setSources(next);
      if ((!pin && !writing()) || !next.some((s) => s.id === now)) choose(pickSource(next, now, threadOnScreen()));
      if (id !== undefined && id === now && stamp !== shown?.stamp) run();
    })));
    return () => {
      gone = true;
      clearTimeout(tending);
      clearTimeout(letGo);
      flush();
      stop();
      setMadeOpener(undefined);
      offDrafts();
      offTabs();
      sized.disconnect();
      desk.removeEventListener("wheel", wheel, { capture: true });
      followWork(undefined);
    };
  });

  /** The chat's window, on the canvas or (full) over all of it: one or the other, never both, as there is only ever one ThreadView. Closed (shut) it is only hidden. */
  const chatWindow = () => (
    <div
      class={{ "chat-at": true, full: full(), shut: !chatOn() }}
      data-win="chat"
      style={!full() ? { left: `${rect("chat").x}px`, top: `${rect("chat").y}px`, width: `${rect("chat").w}px`, height: `${rect("chat").h}px`, "z-index": String(stack().indexOf("chat") + 2) } : {}}
    >
      {/* Takes the focus of a click on its words, which would else go to the desk and give it the arrow keys. */}
      <section class="wk-win chat-win" aria-label="대화" tabindex="-1">
        <Show when={`/${props.chat ?? ""}`} keyed>{(at: string) => props.view(at.slice(1), { foot, inSight: chatSeen, onSay: (text) => say(at.slice(1), text), onFail: () => setSaid(undefined) })}</Show>
        <button type="button" class="chat-close" title="대화 창 닫기" aria-label="대화 창 닫기" onClick={() => openChat(false)}>×</button>
        <Far icon={CHAT_ICON} name="대화" last={props.chat === talk() ? ask()?.text : undefined} />
      </section>
      <For each={EDGES}>{(edge) => <i class={`chat-edge ${edge}`} data-edge={edge} />}</For>
    </div>
  );

  /** One of the panel's screens, or an app. Put away it is gone, not hidden: what it had open leaves the next message with it. */
  const pageWindow = (page: Sheet) => {
    const screen = PAGES.find((p) => p.widget === page);
    const app = () => apps().find((a) => winOf(a) === page);
    const name = () => screen?.label ?? app()?.title ?? "";
    const icon = screen?.icon ?? MADE_ICON;
    return (
      <div class="chat-at" data-win={page} style={{ left: `${rect(page).x}px`, top: `${rect(page).y}px`, width: `${rect(page).w}px`, height: `${rect(page).h}px`, "z-index": String(stack().indexOf(page) + 2) }}>
        <section class="wk-win app-win" aria-label={name()} tabindex="-1">
          <h2 class="wk-bar"><button type="button" class="wk-min" title="창 닫기" aria-label={`${name()} 창 닫기`} onClick={() => layPage(page, false)}>−</button><Icon d={icon} /><b>{name()}</b></h2>
          <div class="app-body">{screen ? screen.view() : <Show when={app()}>{(a) => <Surface id={a().id} rev={a().rev} components={a().components} dataModel={a().dataModel} />}</Show>}</div>
          <Far icon={icon} name={name()} last={isPage(page) ? appLines()[page] : undefined} />
        </section>
        <For each={EDGES}>{(edge) => <i class={`chat-edge ${edge}`} data-edge={edge} />}</For>
      </div>
    );
  };

  /** What a tool's window has in it, by the view it is declared with (window-list.ts). */
  const inside = (app: WorkApp): JSX.Element => {
    const mine = () => feeds().get(app) ?? [];
    const more = () => (log()?.more ?? 0) > 0;
    const feed = () => <Feed app={app} entries={mine()} more={more()} older={older} />;
    switch (APPS[app].view) {
      case "feed": return feed();
      case "screen": return <><Screen thread={thread()} shot={mine().findLast((c) => c.shot !== undefined)?.shot} />{feed()}</>;
      case "docs": return <Docs calls={mine()} more={more()} older={() => older(() => {})} say={Entry} />;
      case "toolbox": return <Toolbox calls={mine()} entries={log()?.entries ?? []} />;
      case "log": return <Log app={app} name={APPS[app].name} entries={log()?.entries ?? []} more={more()} older={older} />;
    }
  };

  /** Every window there is to open here: the chat, the apps made in it and the panel's screens beside a conversation, and the tools' used on this desk. */
  const all = createMemo((): Found[] => [
    ...apps().map((a) => ({ win: winOf(a) as Win, name: a.title, icon: MADE_ICON, out: pages().includes(winOf(a)) })),
    ...(props.chat === undefined ? [] : [{ win: "chat" as Win, name: "대화", icon: CHAT_ICON, out: chatOn() }, ...PAGES.map((p) => ({ win: p.widget as Win, name: p.label, icon: p.icon, out: pages().includes(p.widget) }))]),
    ...wins().map((app) => ({ win: app as Win, name: APPS[app].name, icon: APPS[app].icon, out: out().has(app) })),
  ].map((w) => ({ ...w, pinned: dockWins().includes(w.win) })));
  const pinWin = (win: Win, on: boolean) => {
    const next = on ? [...dockWins(), win] : dockWins().filter((w) => w !== win);
    localStorage.setItem(DOCKED, JSON.stringify(next));
    setDockWins(next);
  };
  let find = () => {};
  /** The windows the user keeps at hand, out on the canvas (a dot) or not, and the way to all others: over the canvas, or on a narrow stage in the line at its foot. */
  const dock = () => (
    <div class="wk-dock" role="group" aria-label="창">
      <For each={all().filter((w) => w.pinned)} keyed={(w: Found) => w.win}>
        {(w) => {
          const does = () => `${w().name} 창${w().out ? "으로 가기" : " 열기"}`;
          return <button type="button" class={{ out: w().out, on: w().win === "chat" ? chatSeen() : w().win === using() }} title={does()} aria-label={does()} onClick={() => goTo(w().win)}><Icon d={w().icon} /><span class="wk-name">{w().name}</span></button>;
        }}
      </For>
      <i class="wk-sep" aria-hidden="true" />
      <Show when={props.chat !== undefined && !covered()}>
        <button type="button" title="쪽지 쓰기 (빈 곳을 두 번 눌러도 돼)" aria-label="쪽지 쓰기" onClick={() => write(inWorld({ x: pane().w / 2 - 120, y: pane().h / 3 }))}><Icon d={SLIP_ICON} /><span class="wk-name">쪽지</span></button>
      </Show>
      <button type="button" title={`다른 창 열기 (${FIND_KEY})`} aria-label="다른 창 열기" onClick={() => find()}><Icon d={APPS.web.icon} /><span class="wk-name">{FIND_KEY}</span></button>
    </div>
  );

  return (
    <aside id="work" ref={floor} class={{ whole: props.chat !== undefined }} aria-label="작업 화면">
      <WorkFind wins={all()} opener={(open) => (find = open)} onOpen={goTo} onPin={pinWin} />
      <div class="wk-stage">
      <Show when={!full()}>{dock()}</Show>
      <div
        class={{ "wk-desk": true, glide: glide(), arrange: grip()?.pull === true, far: view().k < LEGIBLE }}
        ref={desk}
        tabindex="0"
        role="group"
        aria-label="rhobot의 책상"
        style={{ "--x": `${view().x}px`, "--y": `${view().y + top()}px`, "--k": String(view().k) }}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={up}
        onKeyDown={key}
        onDblClick={(e) => { if (bare) write(inWorld(at(e))); }}
        onPaste={(e) => { if (e.target === desk) slips.paste(e, inWorld({ x: pane().w / 2 - 120, y: pane().h / 3 })); }}
        onDragOver={slips.dragOver}
        onDrop={slips.drop}
      >
        <div class="wk-world" ref={world}>
          <Show when={ask()}>
            {(t) => <p class="wk-note" title={t().text} style={{ transform: `translate(${bench().x + 6}px,${bench().y - 120}px) rotate(-1.5deg)` }}><time>{clock(t().at)}</time>{t().text}</p>}
          </Show>
          <For each={wins()}>
            {(app) => (
              <section
                class={{ "wk-win": true, [app]: true, on: app === active(), shut: !out().has(app), hers: order().includes(app), small: small(app) }}
                data-win={app}
                aria-label={APPS[app].name}
                style={{ left: `${rect(app).x}px`, top: `${rect(app).y}px`, width: `${rect(app).w}px`, height: `${rect(app).h}px`, "z-index": String(stack().indexOf(app) + 2), "--c": APPS[app].color, "--wk-screen": `${small(app) ? rect(app).h - 36 : Math.max(120, rect(app).h - 170)}px` }}
              >
                <h2 class="wk-bar"><button type="button" class="wk-min" title="창 닫기" aria-label={`${APPS[app].name} 창 닫기`} onClick={() => dockWin(app, false)}>−</button><Icon d={APPS[app].icon} /><b>{APPS[app].name}</b><Show when={about(app)}>{(s) => <span title={s()}>{s()}</span>}</Show></h2>
                {inside(app)}
                <Far icon={APPS[app].icon} name={APPS[app].name} last={lastDone(feeds().get(app)?.at(-1))} />
                <For each={EDGES}>{(edge) => <i class={`chat-edge ${edge}`} data-edge={edge} />}</For>
              </section>
            )}
          </For>
          <For each={stage().w > 0 ? pages() : []}>{pageWindow}</For>
          <Show when={chatHere() && !full()}>{chatWindow()}</Show>
          {slips.world()}
          <Show when={hand()}>
            {(at) => <svg class="wk-hand" viewBox="0 0 20 24" width="20" height="24" aria-hidden="true" style={{ transform: `translate(${at().x}px,${at().y}px)` }}><path d="M3 2v17l4.500-4 3 7 3.500-1.500-3-6.800H17z" /></svg>}
          </Show>
        </div>
      </div>
      <Show when={props.chat !== undefined && !covered()}>{slips.shelf()}</Show>
      <Show when={chatHere() && full()}>{chatWindow()}</Show>
      </div>
      {/* The chat's form is put here, beside the desk and not in it: the canvas moves and zooms under it, and typing never drags the canvas. It floats over the canvas, which keeps its size as the form grows; under a chat that covers the canvas it takes its own room. */}
      <div class={{ "wk-foot": true, under: covered(), asked: slips.over() === "form" }} ref={foot}>
        {/* She sits on the form's upper edge, so she goes up with it as it grows. */}
        <Show when={!covered() && (log() !== undefined || sources().length === 0)}>
          <div class="wk-who">
            <Ara pose={pose()} arm={grip()?.arm} onClick={follow} />
            {/* The chat window already shows its own answer and questions. */}
            <Show when={!told() && (answer() !== undefined || asks().length > 0)} fallback={
              <Show when={waiting() > 0} fallback={<span class="wk-say">{pose() === "ask" ? "답을 기다리는 중" : doing().text}</span>}>
                <button type="button" class="wk-say" title="할 일 창 열기" onClick={() => goTo("todo")}>네가 볼 것 {waiting()}개</button>
              </Show>
            }>
              <Say doing={doing().mood === "rest" ? undefined : doing().text} said={answer()} asks={asks()} />
            </Show>
          </div>
        </Show>
        <Show when={draft()} keyed>
          {(d: string) => <WorkAsk thread={talk() ?? ""} draft={d} onSay={(text) => say(talk() ?? "", text)} onFail={() => setSaid(undefined)} />}
        </Show>
      </div>
      <div class="wk-status">
        <DrawerToggle />
        <Show when={full()}>{dock()}</Show>
        <Show when={unseen() > 0}><button type="button" class="wk-asks" title="답을 기다리는 질문으로 가기" onClick={() => openChat(false)}>답 기다림 {unseen()}</button></Show>
        <span class="wk-gap" />
        <Show when={pinned()}>
          <button type="button" class="wk-follow" title="도는 일을 저절로 따라간다" onClick={follow}>
            따라가기
          </button>
        </Show>
        <button type="button" class="wk-zoom" title="작게" aria-label="작게" onClick={() => zoomBy(0.8)}>−</button>
        <button type="button" title={back() !== undefined && view() === back()?.at ? "보던 자리로 돌아가기" : "창 모두 보기"} onClick={showAll}>{Math.round(view().k * 100)}%</button>
        <button type="button" class="wk-zoom" title="크게" aria-label="크게" onClick={() => zoomBy(1.25)}>+</button>
        <button type="button" class="wk-close" title="작업 화면 닫기" aria-label="작업 화면 닫기" onClick={() => showWork(false)}>×</button>
      </div>
    </aside>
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
