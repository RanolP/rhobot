import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { getJson, live, on, post } from "./api.ts";
import { ThreadView } from "./thread.tsx";

type Row = { kind: "item" | "subgroup"; id: string; entity: string; depth: number; text: string; big3: boolean; deferred: boolean; done: boolean; url: string | null; count?: number; meta?: Record<string, unknown> };
type BoardNode = { key: string; name: string; header: string; stats: string; rows: Row[] };
type Data = { board: { date: string; empty: boolean; nodes: BoardNode[] }; panes: { today: { date: string; text: string }; last: { date: string; text: string } }; thread: string | null };

const HELP: [string, string][] = [
  ["j / k", "아래 / 위"],
  ["space", "선택 토글 (esc: 선택 해제)"],
  ["b", "big3 토글"],
  ["d", "오늘 보류 토글"],
  ["c", "오늘 완료 토글"],
  ["x", "제거"],
  ["g / G", "하위그룹 묶기 / 풀기"],
  ["[ / ]", "한 칸 위 / 아래로"],
  ["r", "제목 바꾸기"],
  ["s", "작업 상태"],
  ["a", "항목 추가"],
  ["l", "이슈 키 붙이기 (비우면 해제)"],
  ["R", "Jira·PR 새로 모으기"],
  ["enter", "Jira·PR 열기"],
  ["p / o", "직전 스크럼 / 오늘 제출본 카드 펼치기·접기 (esc: 둘 다 접기)"],
  ["클릭", "커서 (⌘/Ctrl·Shift 클릭: 선택 토글)"],
  ["더블클릭", "Jira·PR 열기"],
];

// Like the earlier local board: only in-progress and QA statuses get a colour; the rest stay grey.
const STATUS_CLS: Record<string, string> = { "in progress": "prog", "in qa": "qa", "dev done": "qa" };
const EPIC = /^[A-Z][A-Z0-9]*-\d+$/;

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
/** The submitted copy is markdown: links and strike-through are drawn, so the preview reads like what LAS shows. Links go first so the strike regex never touches a URL. */
const mdlite = (t: string) =>
  esc(t)
    .replace(/\[([^[\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, (_, label: string, url: string) => `<a href="${url}" target="_blank" rel="noopener">${label}</a>`)
    .replace(/~~(.+?)~~/g, "<s>$1</s>");
/** The date header is dropped from the preview: the pane title already says the date (it is dropped on submit too). */
const stripHeader = (t: string) => t.replace(/^# \d{4}-\d{2}-\d{2} 스크럼\n*/, "");
/** The board shows the issue key as a chip, so the row's body drops its leading "KEY:". */
const bodyText = (r: Row) => {
  const key = typeof r.meta?.["jira"] === "string" ? (r.meta["jira"] as string) : undefined;
  return key && r.text.startsWith(`${key}:`) ? r.text.slice(key.length + 1).trim() : r.text;
};

function Chips(props: { row: Row }) {
  const m = () => props.row.meta ?? {};
  const str = (k: string) => (m()[k] === undefined ? "" : String(m()[k]));
  const chip = (k: string, v: string, cls: string, url?: string | null) => {
    const inner = (
      <>
        <Show when={k}><span class="k">{k}</span></Show>
        <Show when={v}><span class={`v ${cls}`}>{v}</span></Show>
      </>
    );
    return url ? <a class="chip" href={url} target="_blank" rel="noopener" onClick={(e) => e.stopPropagation()}>{inner}</a> : <span class="chip">{inner}</span>;
  };
  return (
    <>
      <Show when={str("jira") || str("status")}>
        {chip(str("jira"), str("status"), STATUS_CLS[str("status").toLowerCase()] ?? "", str("jira") ? props.row.url : null)}
      </Show>
      <Show when={str("repo") && str("pr")}>
        {chip(`${str("repo").split("/").pop()} #${str("pr")}`, m()["draft"] ? "Draft" : "", "draft", `https://github.com/${str("repo")}/pull/${str("pr")}`)}
      </Show>
    </>
  );
}

/** Drag a split line; the share is kept in localStorage, clamped to 10–90% so a pane never vanishes with its handle. */
function splitter(axis: "x" | "y", key: string, set: (v: number) => void) {
  return (e: PointerEvent) => {
    const gutter = e.currentTarget as HTMLElement;
    const box = gutter.parentElement!.getBoundingClientRect();
    e.preventDefault();
    gutter.setPointerCapture(e.pointerId);
    gutter.classList.add("drag");
    let last = 50;
    const move = (ev: PointerEvent) => {
      const raw = axis === "x" ? (ev.clientX - box.left) / box.width : (ev.clientY - box.top) / box.height;
      last = Math.min(90, Math.max(10, raw * 100));
      set(last);
    };
    const up = () => {
      gutter.classList.remove("drag");
      gutter.removeEventListener("pointermove", move);
      gutter.removeEventListener("pointerup", up);
      localStorage.setItem(key, String(last));
    };
    gutter.addEventListener("pointermove", move);
    gutter.addEventListener("pointerup", up);
  };
}

const STYLE = `
.sb{--ok:#1a7f37;--prog:var(--accent,#0071e3);--attn:#9a6700;--epic:#7d3ec3}
.sb.outer{display:grid;grid-template-columns:minmax(0,var(--z,68%)) 7px minmax(16rem,1fr);height:100%;min-width:0;min-height:0}
.sb .scrum-board{position:relative}
@media (max-width:640px){.sb.outer{grid-template-columns:minmax(0,1fr);grid-template-rows:minmax(0,1fr) minmax(0,1fr)}.sb.outer>.gutter{display:none}.sb.outer>section{border-top:1px solid var(--border)}}
.sb .board{height:100%;padding-top:2.2rem;padding-bottom:3rem}
.sb .drawer{position:absolute;right:.25rem;width:50%;min-width:min(20rem,100%);display:flex;flex-direction:column;align-items:stretch;z-index:5;pointer-events:none}
.sb .drawer.top{top:0}.sb .drawer.bottom{bottom:0;flex-direction:column-reverse}
.sb .drawer>*{pointer-events:auto}
.sb .drawer .card{align-self:stretch;display:grid;grid-template-rows:0fr;transition:grid-template-rows .22s ease;background:var(--surface,#fff);border:0 solid var(--border);box-shadow:0 12px 32px rgba(0,0,0,.18)}
.sb .drawer.top .card{border-radius:0 0 12px 12px}.sb .drawer.bottom .card{border-radius:12px 12px 0 0}
.sb .drawer.open .card{grid-template-rows:1fr;border-width:1px;border-radius:0}
.sb .drawer:not(.open) .card{box-shadow:none}
.sb .drawer .card>div{min-height:0;max-height:50vh;overflow:auto;overscroll-behavior:contain;padding:0 1.25rem}
.sb .drawer.open .card>div{padding:.9rem 1.25rem}
.sb .drawer .card pre{margin:0;white-space:pre-wrap;font-size:.82rem;line-height:1.8}
.sb .drawer .tab{margin:0;padding:.3rem .9rem;font-size:.75rem;font-weight:600;color:var(--muted,#6e6e73);background:var(--surface,#fff);border:1px solid var(--border);cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.08)}
.sb .drawer .tab:hover{color:var(--text,#18181b)}
.sb .drawer.top .tab{border-top:none;border-radius:0 0 10px 10px}
.sb .drawer.bottom .tab{border-bottom:none;border-radius:10px 10px 0 0}
.sb .pane{overflow:auto;overscroll-behavior:contain;min-width:0;min-height:0;padding:1rem 1.25rem}
.sb .gutter{position:relative}
.sb .gutter::before{content:"";position:absolute;inset:-3px;z-index:1}
.sb .gutter::after{content:"";position:absolute;background:var(--border);transition:background .18s,transform .18s}
.sb .gutter.v{cursor:col-resize}.sb .gutter.h{cursor:row-resize}
.sb .gutter.v::after{top:0;bottom:0;left:3px;width:1px}.sb .gutter.h::after{left:0;right:0;top:3px;height:1px}
.sb .gutter:hover::after,.sb .gutter.drag::after{background:var(--prog)}
.sb .gutter.v:hover::after,.sb .gutter.v.drag::after{transform:scaleX(3)}
.sb .gutter.h:hover::after,.sb .gutter.h.drag::after{transform:scaleY(3)}
.sb .pane h2{position:sticky;top:-1rem;margin:-1rem -1.25rem .6rem;padding:1rem 1.25rem .4rem;font-size:.75rem;font-weight:600;letter-spacing:.05em;color:var(--muted,#6e6e73);background:color-mix(in srgb,var(--bg,#fff) 88%,transparent);backdrop-filter:blur(12px);z-index:2}
.sb .pane pre{margin:0;white-space:pre-wrap;font-size:.82rem;line-height:1.8}
.sb .stale pre{opacity:.7}
.sb .pane pre s{opacity:.6}
.sb .pane pre a{color:var(--prog);text-decoration:none}.sb .pane pre a:hover{text-decoration:underline}
.sb .node{margin:0 0 1.1rem}
.sb .node>.head{padding:0 .8rem .35rem;font-size:.75rem;font-weight:600;letter-spacing:.04em;color:var(--muted,#6e6e73)}
.sb .head .stats{float:right;font-weight:400;font-variant-numeric:tabular-nums}
.sb .node>.list{background:var(--surface,#fff);border:1px solid var(--border);border-radius:10px;overflow:hidden}
.sb .node.epic>.head{padding:.4rem .8rem;color:#fff;background:var(--epic);border-radius:10px 10px 0 0}
.sb .node.epic>.head .stats{color:rgba(255,255,255,.75)}
.sb .node.epic>.list{border-radius:0 0 10px 10px;border-top:none}
.sb .row{position:relative;display:flex;align-items:baseline;gap:.5rem;padding:.45rem .8rem;cursor:default}
.sb .row+.row{border-top:1px solid var(--border)}
.sb .row.d1{padding-left:2.4rem;background:color-mix(in srgb,currentColor 4%,transparent)}
.sb .row.big3{background:color-mix(in srgb,var(--ok) 10%,transparent)}
.sb .row:hover{filter:brightness(.96)}
.sb .row.cursor{background:color-mix(in srgb,var(--prog) 10%,transparent);outline:1.5px solid var(--prog);outline-offset:-1.5px;border-radius:6px}
.sb .row.sel{background:color-mix(in srgb,var(--prog) 18%,transparent)}
.sb .id{flex:none;min-width:2.2em;text-align:right;font:11px/1.6 ui-monospace,monospace;color:var(--muted,#6e6e73)}
.sb .mark{flex:none;width:9px;font-size:9px}
.sb .big3>.mark::before{content:"●";color:var(--ok)}
.sb .deferred>.mark::before{content:"○";opacity:.6}
.sb .done>.mark::before{content:"✓";color:var(--ok);font-size:10px}
.sb .body{flex:1;min-width:0}
.sb .deferred .body{opacity:.6}
.sb .done .body{text-decoration:line-through;opacity:.6}
.sb .sub .body::before{content:"▾";margin-right:.4rem;font-size:10px;opacity:.6}
.sb .chip{flex:none;display:inline-flex;overflow:hidden;border-radius:2em;font-size:11px;font-weight:590;line-height:1.45;text-decoration:none;white-space:nowrap}
.sb .chip>span{padding:2px 9px}
.sb .chip{color:var(--text,#18181b)}
.sb .chip>.k{background:color-mix(in srgb,var(--text,#18181b) 80%,transparent);color:var(--surface,#fff)}
.sb a.chip:hover>.k{background:var(--prog)}
.sb .chip>.v{background:color-mix(in srgb,currentColor 12%,transparent);opacity:.85}
.sb .chip>.v.prog{background:color-mix(in srgb,var(--prog) 16%,transparent);color:var(--prog);opacity:1}
.sb .chip>.v.qa{background:color-mix(in srgb,var(--ok) 18%,transparent);color:var(--ok);opacity:1}
.sb .chip>.v.draft{background:color-mix(in srgb,var(--attn) 22%,transparent);color:var(--attn);opacity:1}
.sb .keys{margin:.6rem 0 0;font-size:11px;line-height:1.7;color:var(--muted,#6e6e73)}
.sb .keys b{font-family:ui-monospace,monospace;font-weight:inherit;color:var(--fg,inherit)}
.sb .msg.bad{color:var(--danger,#d70015)}
.sb dialog{border:1px solid var(--border);border-radius:14px;padding:1.2rem 1.4rem;max-width:min(430px,80vw);background:var(--surface,#fff);color:inherit}
.sb dialog h3{margin:0 0 .5rem;font-size:.9rem}
.sb dialog ul{margin:0 0 .8rem;padding-left:1.1rem;max-height:40vh;overflow:auto;line-height:1.9;opacity:.8}
`;

/**
 * 스크럼: today's board, driven by keyboard like the earlier local board. rhobot collects; the user picks focus,
 * defers, finishes and groups here. Keys act only while the board has focus, so typing elsewhere never fires them.
 * Each key goes straight to the store (/api/scrum/cmd); the stream's scrum stamp brings the new board back.
 */
export function ScrumView(props: { thread?: string }) {
  const [data, setData] = createSignal<Data | undefined>();
  // The cursor is kept by entity, so after an edit redraws the board the hand stays on the same item.
  const [curId, setCurId] = createSignal<string | undefined>();
  const [sel, setSel] = createSignal<Set<string>>(new Set());
  const [msg, setMsg] = createSignal<{ text: string; bad: boolean }>({ text: "", bad: false });
  const [help, setHelp] = createSignal(false);
  const [pending, setPending] = createSignal<{ title: string; names: string[]; run: () => void } | undefined>();
  // The last and today's submitted copies are a reference, not a workspace: cards that slide over the board (p, o) and fold away.
  const drawer = (k: string) => {
    const [v, set] = createSignal(localStorage.getItem(k) === "1");
    return [v, (x: boolean) => (set(x), localStorage.setItem(k, x ? "1" : "0"))] as const;
  };
  const [last, setLast] = drawer("scrum.peek.last");
  const [today, setToday] = drawer("scrum.peek.today");
  const [z, setZ] = createSignal(Number(localStorage.getItem("scrum.split.z")) || 68);
  let dialog!: HTMLDialogElement;
  let boardEl!: HTMLElement;
  onSettled(() =>
    live(
      async () => {
        const d = await getJson<Data>("/api/scrum");
        if (d) setData(d);
      },
      (run) => on("scrum", run),
    ),
  );
  const rows = createMemo(() => (data()?.board.nodes ?? []).flatMap((n) => n.rows));
  const cur = createMemo(() => {
    const i = rows().findIndex((r) => r.entity === curId());
    return i >= 0 ? i : 0;
  });
  const row = () => rows()[cur()];
  const moveTo = (i: number) => setCurId(rows()[Math.max(0, Math.min(i, rows().length - 1))]?.entity);
  const targets = () => (sel().size ? [...sel()] : row() ? [row()!.id] : []);
  const send = async (cmd: string, args: string[]) => {
    const res = await post("/api/scrum/cmd", { cmd, args });
    const body = (await res.json().catch(() => ({ msg: res.statusText }))) as { msg?: string };
    const text = body.msg ?? "";
    setMsg({ text, bad: !res.ok || text.startsWith("error") });
    setSel(new Set<string>());
  };
  // A destructive key stops once on a sheet naming its targets; Enter/y runs, Esc/n cancels, so a slipped finger touches nothing.
  const confirmRun = (title: string, ids: string[], run: () => void) => {
    if (!ids.length) return;
    setPending({ title, names: ids.map((id) => rows().find((r) => r.id === id)?.text ?? id), run });
    dialog.showModal();
  };
  const closeConfirm = (ran: boolean) => {
    const p = pending();
    setPending(undefined);
    dialog.close();
    boardEl.focus();
    if (ran) p?.run();
    else setMsg({ text: "취소됨", bad: false });
  };
  const ask = (q: string, f: (v: string) => void) => {
    const v = prompt(q);
    if (v !== null) f(v.trim());
  };
  const key = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key;
    const r = row();
    const handled = () => e.preventDefault();
    if (k === "j" || k === "ArrowDown") (handled(), moveTo(cur() + 1));
    else if (k === "k" || k === "ArrowUp") (handled(), moveTo(cur() - 1));
    else if (k === " ") {
      handled();
      if (r) setSel((s) => { const n = new Set(s); n.has(r.id) ? n.delete(r.id) : n.add(r.id); return n; });
    } else if (k === "Escape") (setSel(new Set<string>()), setHelp(false), setLast(false), setToday(false));
    else if (k === "p") setLast(!last());
    else if (k === "o") setToday(!today());
    else if (k === "?") setHelp(!help());
    else if (k === "b") {
      // big3 replaces the whole set, so a toggle is the symmetric difference with the current one
      const now = new Set(rows().filter((x) => x.big3).map((x) => x.id));
      for (const id of targets()) now.has(id) ? now.delete(id) : now.add(id);
      void send("big3", [...now]);
    } else if (k === "d") { const t = targets(); confirmRun("보류 토글", t, () => void send("defer", t)); }
    else if (k === "c") { const t = targets(); confirmRun("오늘 완료 표시", t, () => void send("done", t)); }
    else if (k === "x") { const t = targets(); confirmRun("제거", t, () => void send("remove", t)); }
    else if (k === "g") (handled(), ask("하위그룹 이름:", (v) => v && void send("subgroup", [...targets(), v])));
    else if (k === "G") void send("subgroup", [...targets(), "--clear"]);
    else if (k === "[" && r) void send("shift", [r.id, "up"]);
    else if (k === "]" && r) void send("shift", [r.id, "down"]);
    else if (k === "r" && r) (handled(), ask("새 제목:", (v) => v && void send("rename", [r.id, v])));
    else if (k === "s" && r) (handled(), ask("작업 상태(비우면 해제):", (v) => void send("state", [r.id, v])));
    else if (k === "a") (handled(), ask("추가할 항목(오늘 끝낼 결과로):", (v) => v && void send("add", [v])));
    else if (k === "l" && r) (handled(), ask("이슈 키(비우면 해제):", (v) => void send("link", [r.id, v || "--clear"])));
    else if (k === "R") {
      handled();
      setMsg({ text: "Jira·PR 모으는 중…", bad: false });
      void post("/api/scrum/sync", {}).then(async (res) => setMsg({ text: ((await res.json().catch(() => ({ msg: res.statusText }))) as { msg?: string }).msg ?? "", bad: !res.ok }));
    }
    else if (k === "Enter" && r?.url) window.open(r.url, "_blank", "noopener");
  };
  const toggleSel = (id: string) => setSel((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  return (
    <div class="sb outer" style={{ "--z": `${z()}%` }}>
      <style>{STYLE}</style>
      <main id="main" class="scrum-board" style={{ "min-width": "0", "min-height": "0", overflow: "hidden" }}>
        {/* The board takes the full width; the submitted copies float over its right side only while opened. */}
        <section ref={boardEl} class="pane board" tabindex="0" onKeyDown={key} aria-label="스크럼 보드 (단축키는 ?)" style={{ outline: "none" }}>
            <h1 style={{ margin: "0 0 1rem" }}>
              {data()?.board.date ?? ""} 스크럼
            </h1>
            <Show when={data() && !data()!.board.empty} fallback={<p class="meta">{data() ? "오늘 보드가 아직 없어. rhobot이 모으면 여기 뜬다." : "불러오는 중…"}</p>}>
              <For each={data()!.board.nodes} keyed={(n: BoardNode) => n.key}>
                {(node) => (
                  <div class={`node${EPIC.test(node().key) ? " epic" : ""}`}>
                    <div class="head">
                      {node().name} <span class="stats">{node().stats}</span>
                    </div>
                    <div class="list">
                      <For each={node().rows} keyed={(r: Row) => r.entity}>
                        {(r) => {
                          const index = () => rows().findIndex((x) => x.entity === r().entity);
                          const cls = () => ["row", `d${r().depth}`, r().kind === "subgroup" ? "sub" : "", r().big3 ? "big3" : "", r().deferred ? "deferred" : "", r().done ? "done" : "", index() === cur() ? "cursor" : "", sel().has(r().id) ? "sel" : ""].filter(Boolean).join(" ");
                          return (
                            <div
                              class={cls()}
                              onClick={(e) => {
                                if (e.metaKey || e.ctrlKey || e.shiftKey) toggleSel(r().id);
                                setCurId(r().entity);
                              }}
                              onDblClick={() => r().url && window.open(r().url!, "_blank", "noopener")}
                            >
                              <span class="id">{r().id}</span>
                              <span class="mark" />
                              <span class="body">
                                {bodyText(r())}
                                <Show when={r().kind === "subgroup"}>
                                  <span class="meta"> {r().count}건</span>
                                </Show>
                              </span>
                              <Chips row={r()} />
                            </div>
                          );
                        }}
                      </For>
                    </div>
                  </div>
                )}
              </For>
            </Show>
            <p class={`meta msg${msg().bad ? " bad" : ""}`} aria-live="polite" style={{ "white-space": "pre-wrap" }}>{msg().text}</p>
            {/* The key guide stays put; a command's result shows above it instead of replacing it. */}
            <p class="keys">
              <b>j/k</b> 이동 · <b>Space</b> 선택 · <b>c</b> 완료 · <b>d</b> 보류 · <b>b</b> big3 · <b>x</b> 제거 · <b>g</b> 묶기 · <b>G</b> 해제 · <b>[ ]</b> 순서 · <b>r</b> 제목 · <b>s</b> 상태 · <b>a</b> 추가 · <b>l</b> 키 · <b>R</b> 모으기 · <b>Enter</b> 링크 · <b>p</b> 직전 · <b>o</b> 오늘 제출본 · <b>?</b> 도움말
            </p>
            <Show when={help()}>
              <table class="meta">
                <tbody>
                  <For each={HELP}>{(h) => <tr><td><kbd>{h[0]}</kbd></td><td>{h[1]}</td></tr>}</For>
                </tbody>
              </table>
            </Show>
          </section>
          {/* Two sliding cards: the last scrum hangs from the top edge, today's copy rises from the bottom; each tab opens its own. */}
          <div class={`drawer top${last() ? " open" : ""}`}>
            <div class="card stale">
              <div>
                <pre innerHTML={mdlite(stripHeader(data()?.panes.last.text ?? ""))} />
              </div>
            </div>
            <button class="tab" aria-expanded={last() ? "true" : "false"} title="직전 스크럼 (p)" onClick={() => (setLast(!last()), boardEl.focus())}>
              {last() ? "▴" : "▾"} 직전 스크럼{data()?.panes.last.date ? ` ${data()!.panes.last.date}` : ""}
            </button>
          </div>
          <div class={`drawer bottom${today() ? " open" : ""}`}>
            <div class="card">
              <div>
                <pre innerHTML={mdlite(stripHeader(data()?.panes.today.text ?? ""))} />
              </div>
            </div>
            <button class="tab" aria-expanded={today() ? "true" : "false"} title="지금 보드로 만든 오늘 제출본 미리보기 (o)" onClick={() => (setToday(!today()), boardEl.focus())}>
              {today() ? "▾" : "▴"} 오늘 제출본 미리보기{data()?.panes.today.date ? ` ${data()!.panes.today.date}` : ""}
            </button>
          </div>
        <dialog
          ref={dialog}
          onKeyDown={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (e.key === "Enter" || e.key === "y") closeConfirm(true);
            else if (e.key === "Escape" || e.key === "n") closeConfirm(false);
          }}
          onCancel={(e) => (e.preventDefault(), closeConfirm(false))}
        >
          <h3>{pending()?.title} — {pending()?.names.length ?? 0}건</h3>
          <ul>
            <For each={pending()?.names ?? []}>{(n) => <li>{n}</li>}</For>
          </ul>
          <p class="meta"><b>Enter</b> / <b>y</b> 실행 · <b>Esc</b> / <b>n</b> 취소</p>
        </dialog>
      </main>
      {/* The board's three panes and the chat compete for width, so the chat's edge drags like the inner splits. */}
      <div class="gutter v" onPointerDown={splitter("x", "scrum.split.z", setZ)} />
      {/* The board is a widget of the scrum channel (the thread that owns the daily scrum schedule), drawn beside its chat. */}
      <section aria-label="스크럼 세션" style={{ "min-width": "0", "min-height": "0", display: "grid", "grid-template-rows": "minmax(0,1fr)" }}>
        <Show when={props.thread ?? data()?.thread} keyed fallback={<p class="meta" style={{ padding: "1rem" }}>{data() ? "스크럼 세션이 아직 없어. 평일 스크럼 예약을 건 스레드가 여기 붙는다." : ""}</p>}>
          {(t: string) => <ThreadView id={t} />}
        </Show>
      </section>
    </div>
  );
}
