import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { debug, getJson, href, navigate, on, post, refresh, route, setDebug } from "./api.ts";

type Node = { id: string; title?: string; open: boolean; origin: { interface: string }; agent?: string; auto?: boolean; parent?: string; causeType?: string; kind?: "dispatch" };
type Row = { node: Node; depth: number };
type Item = { row?: Row; fold?: { parent: string; count: number; depth: number } };
type Side ={ live: Row[]; ended: Row[]; waiting: Record<string, number>; busy: string[]; main?: string[] };

/**
 * The chat platform a thread talks on, as its official logo before the title (title attribute names it).
 * Telegram and Discord marks: Simple Icons (CC0) paths in the brands' own colours. The web chat is rhobot's own and has no brand: a plain chat bubble.
 */
const PLATFORM: Record<string, { path: string; color: string; name: string; stroke?: boolean; viewBox?: string }> = {
  TelegramDM: {
    name: "Telegram",
    color: "#26A5E4",
    // Only the paper plane of the mark (the circle dropped), framed by its own viewBox so it fills the icon box.
    viewBox: "4.8 6.45 12.8 12.8",
    path: "M16.906 7.224c.1-.002.321.023.465.14a.506.506 0 0 1 .171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z",
  },
  DiscordDM: {
    name: "Discord",
    color: "#5865F2",
    path: "M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z",
  },
  WebChat: { name: "웹챗", color: "currentColor", stroke: true, path: "M7.9 20A9 9 0 1 0 4 16.1L2 22Z" },
};

/** The thread list: lives for the whole app, so its scroll, folds and the ended section survive every view change. */
export function Sidebar() {
  const [data, setData] = createSignal<Side>({ live: [], ended: [], waiting: {}, busy: [] });
  const [archived, setArchived] = createSignal<Set<string>>(new Set());
  // The server pushes the list when it changes; refresh() (after an archive) reads it at once.
  onSettled(() => {
    const stopPush = on("sidebar", (d) => setData(d as Side));
    const read = async () => {
      const d = await getJson<Side>("/api/sidebar");
      if (d) setData(d);
    };
    addEventListener("rhobot:refresh", read);
    return () => {
      stopPush();
      removeEventListener("rhobot:refresh", read);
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
  // Ended dispatches fold into one line under their parent: they are history, not work in progress.
  const [unfolded, setUnfolded] = createSignal<Set<string>>(new Set());
  const sections = createMemo(() => {
    const d = data();
    const groups: Row[][] = [];
    for (const r of d.live) {
      if (r.depth === 0 || groups.length === 0) groups.push([r]);
      else groups[groups.length - 1]!.push(r);
    }
    const main: Item[] = [], need: Item[] = [], running: Item[] = [], rest: Item[] = [];
    for (const g of groups) {
      const items: Item[] = [];
      const done = g.filter((r) => r.depth > 0 && r.node.kind === "dispatch" && !r.node.open && r.node.id !== current());
      const head = g[0]!.node.id;
      for (const r of g) if (!done.includes(r)) items.push({ row: r });
      if (done.length > 0) {
        if (unfolded().has(head)) for (const r of done) items.push({ row: r });
        else items.splice(1, 0, { fold: { parent: head, count: done.length, depth: done[0]!.depth } });
      }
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
  const toggleFold = (id: string) => setUnfolded((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  return (
    <nav id="side">
      <p class="links">
        <a href={href("/news")} class={{ current: route() === "/news" }}>What's New</a> · <a href={href("/status")} class={{ current: route() === "/status" }}>Status</a> · <a href={href("/settings")} class={{ current: route() === "/settings" }}>Settings</a> · <a href={href("/storybook")} class={{ current: route() === "/storybook" }}>Storybook</a> ·{" "}
        <label title="모든 스레드(이벤트·파견·끝난 것)를 보고, + New chat이 새 스레드를 연다">
          <input type="checkbox" checked={debug()} onChange={(e) => setDebug(e.currentTarget.checked)} /> 디버그
        </label>
      </p>
      <ul class="tree">
        <li>
          <Show when={debug() || webMain() === undefined} fallback={<a href={href(`/threads/${encodeURIComponent(webMain()!)}`)} class={{ current: current() === webMain() }}>💬 웹 대화</a>}>
            <a href={href("/")} class={{ current: route() === "/" }}>{debug() ? "+ New chat" : "💬 웹 대화 시작"}</a>
          </Show>
        </li>
      </ul>
      <Show when={(data().main ?? []).length === 0}>
        <p class="side-section">💬 메인 대화</p>
        <p class="meta">웹에서 말을 걸거나, 텔레그램 메인 채팅·디스코드 DM에 말을 걸면 여기 생겨.</p>
      </Show>
      <For each={sections()} keyed={(s: { label: string }) => s.label}>
        {(s) => (
          <>
            <Show when={sections().length > 1 || s().items === sections()[0]?.items && (data().main ?? []).length > 0}>
              <p class="side-section">{s().label}</p>
            </Show>
            <ul class="tree">
              <For each={s().items} keyed={(i: Item) => (i.row ? i.row.node.id : `fold:${i.fold!.parent}`)}>
                {(i) => (
                  <Show when={i().fold} fallback={row(() => i().row!)}>
                    <li style={{ "padding-left": `${(i().fold!.depth * 0.9).toFixed(1)}rem` }}>
                      <span class="twig">└</span>
                      <button type="button" class="fold" onClick={() => toggleFold(i().fold!.parent)}>
                        🚩 끝난 파견 {i().fold!.count}개
                      </button>
                    </li>
                  </Show>
                )}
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
    </nav>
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
          <Show when={props.busy}>
            <span class="busy" title="thinking...">●</span>{" "}
          </Show>
          <Show when={props.waiting}>
            <span class="badge" title={`답 대기 ${props.waiting}건`}>{props.waiting}</span>{" "}
          </Show>
          <Show when={dispatch()}>🚩 </Show>
          <Show when={platform()}>
            <svg class="platform" viewBox={platform()?.viewBox ?? "0 0 24 24"} width="13" height="13" role="img" aria-label={platform()?.name} style={{ "vertical-align": "-2px", "margin-right": "0.3em", "flex-shrink": "0" }}>
              <title>{platform()?.name}</title>
              <path d={platform()?.path} fill={platform()?.stroke ? "none" : platform()?.color} stroke={platform()?.stroke ? platform()?.color : "none"} stroke-width={platform()?.stroke ? "2" : undefined} stroke-linejoin="round" />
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
