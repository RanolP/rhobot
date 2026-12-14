import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { getJson, href, navigate, on, post, refresh, route } from "./api.ts";

type Node = { id: string; title?: string; open: boolean; origin: { interface: string }; agent?: string; auto?: boolean; parent?: string; causeType?: string; kind?: "dispatch" };
type Row = { node: Node; depth: number };
type Item = { row?: Row; fold?: { parent: string; count: number; depth: number } };
type Side ={ live: Row[]; ended: Row[]; waiting: Record<string, number>; busy: string[]; main?: string[] };

/** The chat platform a thread talks on, as an icon before its title (title attribute names it). */
const PLATFORM: Record<string, { icon: string; name: string }> = {
  TelegramDM: { icon: "✈️", name: "Telegram" },
  DiscordDM: { icon: "🎮", name: "Discord" },
  WebChat: { icon: "🌐", name: "웹챗" },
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
    return [
      { label: "💬 메인 대화", items: main },
      { label: "답 기다림", items: need },
      { label: "작업 중", items: running },
      { label: "열린 스레드", items: rest },
    ].filter((s) => s.items.length > 0);
  });
  const toggleFold = (id: string) => setUnfolded((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  return (
    <nav id="side">
      <p class="links">
        <a href={href("/news")} class={{ current: route() === "/news" }}>What's New</a> · <a href={href("/status")} class={{ current: route() === "/status" }}>Status</a> · <a href={href("/settings")} class={{ current: route() === "/settings" }}>Settings</a> · <a href={href("/storybook")} class={{ current: route() === "/storybook" }}>Storybook</a>      </p>
      <ul class="tree">
        <li>
          <a href={href("/")} class={{ current: route() === "/" }}>+ New chat</a>
        </li>
      </ul>
      <Show when={(data().main ?? []).length === 0}>
        <p class="side-section">💬 메인 대화</p>
        <p class="meta">텔레그램 메인 채팅이나 디스코드 DM에 말을 걸면 여기 생겨.</p>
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
      <details>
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
            <span class="platform" title={platform()?.name}>{platform()?.icon} </span>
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
