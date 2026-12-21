import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { debug, debugHref, getJson, href, navigate, on, post, refresh, route } from "./api.ts";
import { type Mine, todoCount } from "./todo.tsx";
import type { Req } from "./thread.tsx";
import { tooltip } from "./tooltip.ts";

type Node = { id: string; title?: string; topic?: string; open: boolean; origin: { interface: string }; agent?: string; auto?: boolean; parent?: string; causeType?: string; channel?: true; widget?: string; kind?: "dispatch"; at?: string };
type Row = { node: Node; depth: number };
type Item = { row: Row };
type AmpRow = { id: string; title: string; updated?: string };
/** How many recent Amp threads the sidebar lists; the Amp page has the rest. */
const AMP_ROWS = 8;
type Side ={ live: Row[]; ended: Row[]; waiting: Record<string, number>; busy: string[]; main?: string[]; todos?: Req[]; mine?: Mine[] };

/**
 * The chat platform a thread talks on, as its official logo before the title (title attribute names it).
 * Telegram and Discord marks: Simple Icons (CC0) paths in the brands' own colours. The web chat is rhobot's own and has no brand: a globe.
 */
type Platform = { path: string; color: string; name: string; stroke?: boolean; viewBox?: string; parts?: { d: string; color: string }[] };

/** A platform mark's paths: one path in one colour, or a multicolour mark's parts. */
function PlatformPaths(props: { p: Platform | undefined }) {
  return (
    <Show when={props.p?.parts} fallback={<path d={props.p?.path} fill={props.p?.stroke ? "none" : props.p?.color} stroke={props.p?.stroke ? props.p?.color : "none"} stroke-width={props.p?.stroke ? "2" : undefined} stroke-linejoin="round" />}>
      <For each={props.p?.parts ?? []}>{(part) => <path d={part.d} fill={part.color} />}</For>
    </Show>
  );
}

const PLATFORM: Record<string, Platform> = {
  TelegramDM: {
    name: "Telegram",
    color: "#26A5E4",
    // Only the paper plane of the mark (the circle dropped), framed by its own viewBox so it fills the icon box.
    viewBox: "4.4 6.0 13.3 13.3",
    path: "M16.906 7.224c.1-.002.321.023.465.14a.506.506 0 0 1 .171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z",
  },
  DiscordDM: {
    name: "Discord",
    color: "#5865F2",
    path: "M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z",
  },
  // Slack left Simple Icons, so its four-colour hash is drawn from parts, each in the brand's own colour.
  Slack: {
    name: "Slack",
    color: "#4A154B",
    path: "",
    parts: [
      { color: "#E01E5A", d: "M5.042 15.165a2.528 2.528 0 0 1-2.52 2.523A2.528 2.528 0 0 1 0 15.165a2.527 2.527 0 0 1 2.522-2.52h2.52v2.52zM6.313 15.165a2.527 2.527 0 0 1 2.521-2.52 2.527 2.527 0 0 1 2.521 2.52v6.313A2.528 2.528 0 0 1 8.834 24a2.528 2.528 0 0 1-2.521-2.522v-6.313z" },
      { color: "#36C5F0", d: "M8.834 5.042a2.528 2.528 0 0 1-2.521-2.52A2.528 2.528 0 0 1 8.834 0a2.528 2.528 0 0 1 2.521 2.522v2.52H8.834zM8.834 6.313a2.528 2.528 0 0 1 2.521 2.521 2.528 2.528 0 0 1-2.521 2.521H2.522A2.528 2.528 0 0 1 0 8.834a2.528 2.528 0 0 1 2.522-2.521h6.312z" },
      { color: "#2EB67D", d: "M18.956 8.834a2.528 2.528 0 0 1 2.522-2.521A2.528 2.528 0 0 1 24 8.834a2.528 2.528 0 0 1-2.522 2.521h-2.522V8.834zM17.688 8.834a2.528 2.528 0 0 1-2.523 2.521 2.527 2.527 0 0 1-2.52-2.521V2.522A2.527 2.527 0 0 1 15.165 0a2.528 2.528 0 0 1 2.523 2.522v6.312z" },
      { color: "#ECB22E", d: "M15.165 18.956a2.528 2.528 0 0 1 2.523 2.522A2.528 2.528 0 0 1 15.165 24a2.527 2.527 0 0 1-2.52-2.522v-2.522h2.52zM15.165 17.688a2.527 2.527 0 0 1-2.52-2.523 2.526 2.526 0 0 1 2.52-2.52h6.313A2.527 2.527 0 0 1 24 15.165a2.528 2.528 0 0 1-2.522 2.523h-6.313z" },
    ],
  },
  // A globe (Lucide's, as one stroked path): the chat that lives on the web.
  WebChat: { name: "웹챗", color: "currentColor", stroke: true, path: "M22 12A10 10 0 1 1 2 12a10 10 0 0 1 20 0ZM12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20M2 12h20" },
};

/**
 * The custom views, each a topic channel's widget. A page whose widget a live channel declared is that channel (listed
 * under 채널, opened as widget beside chat); until one does, it stays a page row here so it is never out of reach.
 */
export const PAGES = [
  { path: "/todo", label: "할 일", widget: "todo" },
  { path: "/scrum", label: "스크럼", widget: "scrum" },
  { path: "/bookmarks", label: "X 북마크", widget: "bookmarks" },
  { path: "/news", label: "What's New", widget: "news" },
  { path: "/amp", label: "Amp 스레드", widget: "amp" },
  { path: "/storybook", label: "Storybook", widget: "storybook" },
];

// The sidebar's list lives at module level: the router reads from it which channel declared a widget.
const [data, setData] = createSignal<Side>({ live: [], ended: [], waiting: {}, busy: [] });
/** The live channel that declared this widget as its own (the newest, when several did). */
/** A channel is named by its fixed topic (the title it was split off with, else its widget's page); the conversation's own title goes under it. */
const channelName = (n: Node): string => n.topic ?? PAGES.find((p) => p.widget === n.widget)?.label ?? n.title ?? n.id;

export const channelOf =(widget: string): string | undefined =>
  data().live.filter((r) => r.node.open && r.node.widget === widget).sort((a, b) => (b.node.at ?? "").localeCompare(a.node.at ?? ""))[0]?.node.id;
/** The widget a thread declared, undefined when it has none or the list has not arrived. */
export const widgetOf = (id: string): string | undefined => data().live.find((r) => r.node.id === id)?.node.widget;

/** Status and Settings are tools, not places the user works in: icon buttons at the sidebar's foot (Lucide activity and settings, stroked). */
const FOOT = [
  { path: "/status", label: "Status", d: ["M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2"] },
  {
    path: "/settings",
    label: "Settings",
    d: [
      "M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z",
      "M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0z",
    ],
  },
];

/** The thread list: lives for the whole app, so its scroll, folds and the ended section survive every view change. */
export function Sidebar() {
  const [archived, setArchived] = createSignal<Set<string>>(new Set());
  const [amp, setAmp] = createSignal<AmpRow[]>([]);
  const [cc, setCc] = createSignal<AmpRow[]>([]);
  // The server pushes the list when it changes; refresh() (after an archive) reads it at once.
  onSettled(() => {
    const stopPush = on("sidebar", (d) => setData(d as Side));
    const read = async () => {
      const d = await getJson<Side>("/api/sidebar");
      if (d) setData(d);
    };
    addEventListener("rhobot:refresh", read);
    // Amp threads live outside rhobot: read once when the panel opens and again when the window comes back into focus (no polling).
    const readAmp = async () => {
      const [d, c] = await Promise.all([getJson<{ threads: AmpRow[] }>("/api/amp/threads"), getJson<{ threads: AmpRow[] }>("/api/cc/sessions")]);
      if (d) setAmp(d.threads);
      if (c) setCc(c.threads);
    };
    void readAmp();
    addEventListener("focus", readAmp);
    return () => {
      stopPush();
      removeEventListener("rhobot:refresh", read);
      removeEventListener("focus", readAmp);
    };
  });
  const current = createMemo(() => /^\/threads\/(.+)$/.exec(route())?.[1]);
  // Optimistic archive: the row leaves the live list on click; a failure puts it back.
  const archive = async (id: string, _name: string) => {
    setArchived((s) => new Set(s).add(id));
    if (current() === id) navigate("/");
    const res = await post("/api/threads/close", { id });
    if (!res.ok) {
      setArchived((s) => { const n = new Set(s); n.delete(id); return n; });
      return void toast(await res.text());
    }
    const { result } = (await res.json()) as { result?: string };
    if (result === "after-turn") toast(`Thread ${id} is mid-turn; it is archived when the turn finishes.`, "ok");
    refresh();
  };
  // An archived row shows as ended at once (dimmed, no ×) until the server's list catches up.
  const row = (r: () => Row) => <ThreadRow row={archived().has(r().node.id) && r().node.open ? { ...r(), node: { ...r().node, open: false } } : r()}current={r().node.id === current()} busy={data().busy.includes(r().node.id)} waiting={data().waiting[r().node.id]} onArchive={archive} />;
  // Live threads by what they ask of the user (Amp's sidebar: what needs you, then what runs, then the rest).
  // Ended dispatches are not listed as a group: the server keeps only those that ended a short while ago, shown inline.
  const sections = createMemo(() => {
    const d = data();
    const groups: Row[][] = [];
    for (const r of d.live) {
      if (r.depth === 0 || groups.length === 0) groups.push([r]);
      else groups[groups.length - 1]!.push(r);
    }
    const main: Item[] = [], need: Item[] = [], running: Item[] = [], rest: Item[] = [];
    for (const g of groups) {
      const items: Item[] = g.map((r) => ({ row: r }));
      const head = g[0]!.node.id;
      // The main conversations (one per chat platform, Claude Duet's one ongoing thread) stay pinned on top whatever they are doing.
      if (d.main?.includes(head)) main.push(...items);
      else if (g.some((r) => d.waiting[r.node.id])) need.push(...items);
      else if (g.some((r) => d.busy.includes(r.node.id))) running.push(...items);
      else rest.push(...items);
    }
    // Outside debug mode the user talks only in the main conversations; the short-lived threads behind them are debug views.
    return [
      { label: "💬 메인 대화", items: main },
      ...(debug()
        ? [
            { label: "답 기다림", items: need },
            { label: "작업 중", items: running },
            { label: "열린 스레드", items: rest },
          ]
        : []),
    ].filter((s) => s.items.length > 0);
  });
  // The web main conversation, where "+ New chat" leads outside debug mode (the chat page starts it while there is none).
  const webMain = createMemo(() => data().live.find((r) => r.depth === 0 && data().main?.includes(r.node.id) && r.node.origin.interface === "WebChat")?.node.id);
  // The other platforms' main conversations (Telegram, Discord, Slack), each shown as its platform, not as a thread.
  const channels = createMemo(() => data().live.filter((r) => r.depth === 0 && data().main?.includes(r.node.id) && r.node.origin.interface !== "WebChat"));
  // Topic channels (Claude Duet's channels): only threads opened as a standing channel (split_thread channel: true).
  // A carved-out job or a question that opened its own thread is not a channel, even when it hangs under the main conversation. Latest activity first.
  const topics = createMemo(() =>
    data()
      .live.filter((r) => r.node.channel === true && !archived().has(r.node.id))
      .sort((a, b) => (b.node.at ?? "").localeCompare(a.node.at ?? "")),
  );
  return (
    <nav id="side">
      {/* The pages are sidebar rows like the conversations below (one column, one hit area, the badge at the row's right end), not a wrapping row of tabs. */}
      <ul class="tree pages">
        {/* 할 일 is its own page (a dashboard); the row carries how many ask for the user now. */}
        <For each={PAGES.filter((p) => channelOf(p.widget) === undefined)}>
          {(p) => (
            <li>
              <a href={href(p.path)} class={{ current: route() === p.path }} aria-current={route() === p.path ? "page" : undefined}>
                <span class="tt">
                  <Show when={p.path === "/todo" && todoCount(data()) > 0}>
                    <span class="marks">
                      <span class="badge">{todoCount(data())}</span>
                    </span>
                  </Show>
                  {p.label}
                </span>
              </a>
            </li>
          )}
        </For>
        <li>
          <Show when={!debug()} fallback={<span class="meta debug" title="이 탭은 모든 스레드(이벤트·파견·끝난 것)를 보고, + New chat이 새 스레드를 연다">🛠 디버그 탭</span>}>
            <a class="debug" href={debugHref()} target="_blank" rel="noopener" title="모든 스레드(이벤트·파견·끝난 것)를 보는 디버그 화면을 새 탭으로 연다">
              <span class="tt">디버그로 열기 ↗</span>
            </a>
          </Show>
        </li>
      </ul>
      {/* Outside debug mode there are no threads, only the conversations: one row per chat platform, like a messenger's chat list. */}
      <Show when={!debug()}>
        <ul class="tree channels">
          <li>
            <a href={href(webMain() === undefined ? "/" : `/threads/${encodeURIComponent(webMain()!)}`)} class={{ current: webMain() === undefined ? route() === "/" : current() === webMain() }}>
              <ChannelName iface="WebChat" busy={webMain() !== undefined && data().busy.includes(webMain()!)} waiting={webMain() === undefined ? undefined : data().waiting[webMain()!]} />
            </a>
          </li>
          <For each={channels()} keyed={(r: Row) => r.node.id}>
            {(r) => (
              <li>
                <a href={href(`/threads/${encodeURIComponent(r().node.id)}`)} class={{ current: current() === r().node.id }} title={r().node.title ?? r().node.id}>
                  <ChannelName iface={r().node.origin.interface} busy={data().busy.includes(r().node.id)} waiting={data().waiting[r().node.id]} />
                </a>
              </li>
            )}
          </For>
        </ul>
        <Show when={topics().length > 0}>
          <p class="side-section">채널</p>
          <ul class="tree channels topics">
            <For each={topics()} keyed={(r: Row) => r.node.id}>
              {(r) => (
                <li>
                  <a href={href(`/threads/${encodeURIComponent(r().node.id)}`)} class={{ current: current() === r().node.id }} aria-current={current() === r().node.id ? "page" : undefined} title={`${r().node.title ?? r().node.id} · ${PLATFORM[r().node.origin.interface]?.name ?? r().node.origin.interface}에서 열림`}>
                    <span class="tt">
                      <Marks busy={data().busy.includes(r().node.id)} waiting={data().waiting[r().node.id]} />
                      <span class="hash" aria-hidden="true"># </span>
                      {channelName(r().node)}
                    </span>
                    <Show when={r().node.title !== undefined && r().node.title !== channelName(r().node)}>
                      <span class="tt sub">{r().node.title}</span>
                    </Show>
                    <Show when={ago(r().node.at)}>
                      {" "}
                      <span class="meta">{ago(r().node.at)}</span>
                    </Show>
                  </a>
                  <button type="button" title="이 채널을 닫는다(기록은 남고 다시 쓰면 열림)" aria-label={`Archive channel ${r().node.title ?? r().node.id}`} onClick={() => archive(r().node.id, r().node.title ?? r().node.id)}>
                    ×
                  </button>
                </li>
              )}
            </For>
          </ul>
        </Show>
        {/* The user's Amp threads, as channel rows: opening one draws its conversation here, not on ampcode.com. */}
        <Show when={amp().length > 0}>
          <p class="side-section">
            <a href={href("/amp")} title="Amp 스레드 전체">Amp</a>
          </p>
          <ul class="tree channels topics amp">
            <For each={amp().slice(0, AMP_ROWS)} keyed={(t: AmpRow) => t.id}>
              {(t) => (
                <li>
                  <a href={href(`/amp/${encodeURIComponent(t().id)}`)} class={{ current: route() === `/amp/${t().id}` }} aria-current={route() === `/amp/${t().id}` ? "page" : undefined} title={`${t().title} · Amp`}>
                    <span class="tt">
                      <span class="hash" aria-hidden="true">⚡ </span>
                      {t().title}
                    </span>
                    <Show when={ago(t().updated)}>
                      {" "}
                      <span class="meta">{ago(t().updated)}</span>
                    </Show>
                  </a>
                </li>
              )}
            </For>
          </ul>
        </Show>
        {/* The user's Claude Code cloud sessions, the same way. */}
        <Show when={cc().length > 0}>
          <p class="side-section">
            <a href={href("/cc")} title="Claude 클라우드 세션 전체">Claude</a>
          </p>
          <ul class="tree channels topics amp">
            <For each={cc().slice(0, AMP_ROWS)} keyed={(t: AmpRow) => t.id}>
              {(t) => (
                <li>
                  <a href={href(`/cc/${encodeURIComponent(t().id)}`)} class={{ current: route() === `/cc/${t().id}` }} aria-current={route() === `/cc/${t().id}` ? "page" : undefined} title={`${t().title} · Claude`}>
                    <span class="tt">
                      <span class="hash" aria-hidden="true">✳ </span>
                      {t().title}
                    </span>
                    <Show when={ago(t().updated)}>
                      {" "}
                      <span class="meta">{ago(t().updated)}</span>
                    </Show>
                  </a>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </Show>
      <Show when={debug()}>
        <ul class="tree">
          <li>
            <a href={href("/")} class={{ current: route() === "/" }}>+ New chat</a>
          </li>
        </ul>
      </Show>
      <For each={debug() ? sections() : []} keyed={(s: { label: string }) => s.label}>
        {(s) => (
          <>
            <Show when={sections().length > 1 || s().items === sections()[0]?.items && (data().main ?? []).length > 0}>
              <p class="side-section">{s().label}</p>
            </Show>
            <ul class="tree">
              <For each={s().items} keyed={(i: Item) => i.row.node.id}>
                {(i) => row(() => i().row)}
              </For>
            </ul>
          </>
        )}
      </For>
      <details hidden={!debug()}>
        <summary>끝난 스레드</summary>
        <Show when={data().ended.length > 0} fallback={<p class="meta">None.</p>}>
          <ul class="tree">
            <For each={data().ended} keyed={(r: Row) => r.node.id}>{row}</For>
          </ul>
        </Show>
      </details>
      <div class="side-foot">
        <For each={FOOT}>
          {(f) => (
            <a href={href(f.path)} class={{ icon: true, current: route() === f.path }} aria-current={route() === f.path ? "page" : undefined} aria-label={f.label} ref={tooltip(f.label)}>
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <For each={f.d}>{(d) => <path d={d} />}</For>
              </svg>
            </a>
          )}
        </For>
      </div>
    </nav>
  );
}

/** How long ago a channel last moved, in a few characters (방금, 12분, 3시간, 5일); nothing when unknown. */
function ago(at: string | undefined): string {
  const t = at === undefined || at === "" ? NaN : Date.parse(at);
  if (Number.isNaN(t)) return "";
  const m = Math.max(0, Math.floor((Date.now() - t) / 60_000));
  return m < 1 ? "방금" : m < 60 ? `${m}분` : m < 1440 ? `${Math.floor(m / 60)}시간` : `${Math.floor(m / 1440)}일`;
}

/** A conversation in the channel list: the platform's mark and name, with what it asks of the user. */
const CHANNEL_LABEL: Record<string, string> = { WebChat: "웹", TelegramDM: "텔레그램", DiscordDM: "디스코드", Slack: "슬랙" };
function ChannelName(props: { iface: string; busy: boolean; waiting: number | undefined }) {
  const p = () => PLATFORM[props.iface];
  return (
    <span class="tt">
      <Marks busy={props.busy} waiting={props.waiting} />
      <Show when={p()} fallback={<>💬 </>}>
        <svg class="platform" viewBox={p()?.viewBox ?? "0 0 24 24"} width="13" height="13" role="img" aria-label={p()?.name} style={{ "vertical-align": "-2px", "margin-right": "0.3em", "flex-shrink": "0" }}>
          <PlatformPaths p={p()} />
        </svg>
      </Show>
      {CHANNEL_LABEL[props.iface] ?? props.iface}
    </span>
  );
}

/** The working dot and the waiting count, floated to the row's right end (first in the DOM so the title ellipsizes before them). */
function Marks(props: { busy: boolean; waiting: number | undefined }) {
  return (
    <Show when={props.busy || props.waiting}>
      <span class="marks">
        <Show when={props.busy}>
          <span class="busy dot" title="thinking..." />
        </Show>
        <Show when={props.waiting}>
          <span class="badge" title={`답 대기 ${props.waiting}건`}>{props.waiting}</span>
        </Show>
      </span>
    </Show>
  );
}

/** Threads the user started by writing: their cause says nothing the title does not. */
const USER_CAUSES = new Set(["webchat.message", "telegram.message", "user.input", "user.decision", "ui.action"]);

function ThreadRow(props: { row: Row; current: boolean; busy: boolean; waiting: number | undefined; onArchive: (id: string, name: string) => void }) {
  const n = () => props.row.node;
  // Machine metadata (cause type, agent) goes to the tooltip; the second line only says what a person would want to know: an event opened it, or it ended.
  const tip = () => `${n().id} · ${n().causeType ?? n().origin.interface}${n().agent === undefined ? "" : ` · ${n().agent}`}${n().parent === undefined ? "" : ` · ${n().parent}에서 열림`}`;
  // A dispatch (파견) is a fork working for its parent: it says so, and ends by itself (no archive button).
  const dispatch = () => n().kind === "dispatch";
  const platform = () => PLATFORM[n().origin.interface];
  const meta = () => (dispatch() ? (n().open ? "파견 중" : "파견 · 끝남") : [n().causeType !== undefined && !USER_CAUSES.has(n().causeType as string) ? n().causeType : "", n().open ? "" : "끝남"].filter(Boolean).join(" · "));
  return (
    <li style={props.row.depth === 0 ? undefined : { "padding-left": `${(props.row.depth * 0.9).toFixed(1)}rem` }}>
      <Show when={props.row.depth > 0}>
        <span class="twig">└</span>
      </Show>
      <a href={href(`/threads/${encodeURIComponent(n().id)}`)} class={{ ended: !n().open, current: props.current }} aria-current={props.current ? "page" : undefined} title={tip()}>
        <span class="tt">
          <Marks busy={props.busy} waiting={props.waiting} />
          <Show when={dispatch()}>🚩 </Show>
          <Show when={platform()}>
            <svg class="platform" viewBox={platform()?.viewBox ?? "0 0 24 24"} width="13" height="13" role="img" aria-label={platform()?.name} style={{ "vertical-align": "-2px", "margin-right": "0.3em", "flex-shrink": "0" }}>
              <title>{platform()?.name}</title>
              <PlatformPaths p={platform()} />
            </svg>
          </Show>
          {n().title ?? n().id}
        </span>
        <Show when={meta()}>
          {" "}
          <span class="meta">{meta()}</span>
        </Show>
      </a>
      <Show when={n().open && !dispatch()}>
        <button type="button" title="Archive (end) this thread" aria-label={`Archive thread ${n().id}`} onClick={() => props.onArchive(n().id, n().title ?? n().id)}>
          ×
        </button>
      </Show>
    </li>
  );
}
