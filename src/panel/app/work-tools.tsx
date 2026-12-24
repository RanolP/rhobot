import { createEffect, createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { type ToolDir, type ToolRow, toolRows, type ToolUse } from "../tool-fs.ts";
import type { WorkEntry } from "../work.ts";
import { getJson } from "./api.ts";
import { type Follow, followEnd } from "./scroll.ts";

type CallEntry = Extract<WorkEntry, { kind: "call" }>;
const FOLDER = "M3 6h6l2 2h10v11H3z";
const RUNS = "M4 5h16v14H4zM8 10l3 2-3 2M13 15h3";
const LENS = "M10.5 4a6.500 6.500 0 1 0 0 13 6.500 6.500 0 0 0 0-13M15.500 15.500L21 21";
const MANUAL = "M5 4h12a2 2 0 0 1 2 2v14H7a2 2 0 0 1-2-2zM9 8h6M9 12h6";
const Mark = (props: { d: string }) => <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d={props.d} /></svg>;
/** How many of a search's finds are named under it. */
const NAMED = 5;

/** One line of the record: the command, and how it went. */
function Run(props: { entry: CallEntry; pick: (id: string) => void }) {
  const c = () => props.entry;
  const use = () => c().use as ToolUse;
  const hits = () => use().hits ?? [];
  return (
    <div class={{ "wk-call": true, "wk-run": true, failed: c().failed === true }}>
      <p class="wk-line" title={c().verb}>
        <Show when={use().op !== "run"} fallback={<b class="ps" aria-hidden="true">❯ </b>}><Mark d={use().op === "find" ? LENS : MANUAL} /></Show>
        {c().cmd}
        <Show when={!c().pending} fallback={<i class="wk-cursor" role="img" aria-label="실행 중" />}>
          <i class="wk-end" role="img" aria-label={c().failed ? "실패" : use().done ? "성공" : "결과를 못 받음"} title={c().failed ? "실패" : use().done ? "성공" : "결과를 못 받음"}>{c().failed ? "✗" : use().done ? "✓" : "–"}</i>
        </Show>
      </p>
      <Show when={c().out}>{(o) => <div class="wk-out">{o()}</div>}</Show>
      <Show when={hits().length > 0}>
        <div class="wk-out wk-hits">
          <For each={hits().slice(0, NAMED)}>{(h) => <button type="button" onClick={() => props.pick(h)}>{h}</button>}</For>
          <Show when={hits().length > NAMED}><span>외 {hits().length - NAMED}개</span></Show>
        </div>
      </Show>
    </div>
  );
}

type TurnEntry = Extract<WorkEntry, { kind: "turn" }>;
const turnIn = (e: WorkEntry): TurnEntry | undefined => (e.kind === "turn" ? e : undefined);
const when = (at: string) => new Date(at).toLocaleString("ko-KR", { timeZone: "Asia/Seoul", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" });

/**
 * The toolbox, as a file browser over the tools: folders on the left; on the right the whole history of what was looked
 * for, taken out and run on this desk, under what each stretch of it was for. calls: the toolbox's own; entries: the
 * desk's, for what started them. Picking a tool or a folder keeps the record to its own calls until it is let go.
 */
export function Toolbox(props: { calls: readonly CallEntry[]; entries: readonly WorkEntry[] }) {
  const [dirs, setDirs] = createSignal<readonly ToolDir[]>([]);
  const [picked, setPicked] = createSignal<string | undefined>(undefined);
  const [wide, setWide] = createSignal<string | undefined>(undefined);
  const [away, setAway] = createSignal(false);
  let tree!: HTMLDivElement;
  let box!: HTMLDivElement;
  let list!: HTMLDivElement;
  let follow: Follow | undefined;
  let gone = false;
  onSettled(() => {
    follow = followEnd(box, list, setAway);
    return () => {
      gone = true;
      follow?.stop();
    };
  });

  const uses = createMemo(() => props.calls.flatMap((c) => c.use ?? []));
  const last = () => uses().at(-1);
  // Looking around is what lists a server's tools, so the folders are read again once such a call is back.
  createEffect(
    () => props.calls.findLast((c) => c.use !== undefined && c.use.op !== "run" && !c.pending)?.id ?? "",
    () => void getJson<{ dirs: ToolDir[] }>("/api/tools").then((v) => { if (v && !gone) setDirs(v.dirs); }),
  );
  const rows = createMemo(() => toolRows(dirs(), uses(), wide()));
  const looking = () => { const u = last(); return u?.op === "find" ? u.find : undefined; };
  const here = () => picked() ?? last()?.at[0];
  const shown = createMemo(() => {
    const p = picked();
    const rows: WorkEntry[] = [];
    let turn: TurnEntry | undefined;
    for (const e of props.entries) {
      if (e.kind === "turn") turn = e;
      else if (e.app === "tools" && (p === undefined || e.use?.at.some((a) => a === p || a.startsWith(`${p}/`)))) {
        if (turn) rows.push(turn);
        turn = undefined;
        rows.push(e);
      }
    }
    return rows;
  });
  const about = () => dirs().flatMap((d) => d.tools).find((t) => t.path === picked())?.about;
  const pick = (id: string) => setPicked(picked() === id ? undefined : id);
  const pickDir = (id: string) => {
    setWide(picked() === id ? undefined : id);
    pick(id);
  };
  createEffect(
    () => `${here()} ${rows().length}`,
    () => queueMicrotask(() => {
      // By hand: scrollIntoView would move the canvas under the window too.
      const row = tree.querySelector<HTMLElement>("[aria-current]");
      if (!row) return;
      if (row.offsetTop < tree.scrollTop) tree.scrollTop = row.offsetTop;
      else if (row.offsetTop + row.offsetHeight > tree.scrollTop + tree.clientHeight) tree.scrollTop = row.offsetTop + row.offsetHeight - tree.clientHeight;
    }),
  );

  const line = (r: ToolRow) => {
    if (r.kind === "more") return <button type="button" class="wk-row wk-in off" onClick={() => setWide(r.dir)}><span>{r.more}개 더</span></button>;
    const now = () => (r.id === here() ? "true" : undefined);
    if (r.kind === "dir") return <button type="button" class={{ "wk-row": true, off: !r.live }} aria-current={now()} title={r.all === 0 ? "아직 목록을 읽지 않은 폴더" : `도구 ${r.all}개`} onClick={() => pickDir(r.id)}><Mark d={FOLDER} /><span>{r.name}</span><small>{r.all || ""}</small></button>;
    return (
      <button type="button" class={{ "wk-row": true, "wk-in": r.id.includes("/"), off: r.n === 0 && !r.hit && !r.taken, hit: r.hit }} aria-current={now()} title={r.about || r.id} onClick={() => pick(r.id)}>
        <Mark d={RUNS} /><span>{r.name}</span>
        <Show when={r.hit}><i title="검색에 걸림"><Mark d={LENS} /></i></Show>
        <Show when={r.taken}><i title="꺼내 봄"><Mark d={MANUAL} /></i></Show>
        <Show when={r.n > 0}><small title={`${r.n}번 실행`}>×{r.n}</small></Show>
      </button>
    );
  };

  return (
    <div class="wk-docs wk-tools">
      <div class="wk-body wk-tree" ref={tree} role="navigation" aria-label="도구 폴더">
        <p class="wk-find" title={looking()}><Mark d={LENS} /><span>{looking() ?? "검색"}</span></p>
        <For each={rows()}>{line}</For>
      </div>
      <div class="wk-wrap">
        <div class="wk-body" ref={box} tabindex="0" aria-label="실행 기록">
          <div ref={list}>
            <Show when={picked()}>{(p) => <p class="wk-only"><b>{p()}</b><button type="button" onClick={() => { setPicked(undefined); setWide(undefined); }}>전체 기록 보기</button><Show when={about()}>{(a) => <span>{a()}</span>}</Show></p>}</Show>
            <For each={shown()} keyed={(e: WorkEntry) => e.id}>
              {(e) => <Show when={turnIn(e())} fallback={<Run entry={e() as CallEntry} pick={pick} />}>{(t) => <p class="wk-when" title={t().text}><time datetime={t().at}>{when(t().at)}</time>{t().text}</p>}</Show>}
            </For>
            <Show when={shown().length === 0}><p class="wk-none">이 책상에서는 아직 안 썼어.</p></Show>
          </div>
        </div>
        <Show when={away()}><button type="button" class="to-end" title="맨 아래로" aria-label="맨 아래로" onClick={() => follow?.toEnd()}>↓</button></Show>
      </div>
    </div>
  );
}
