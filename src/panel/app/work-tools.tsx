import { createEffect, createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { type ToolDir, type ToolRow, toolRows, type ToolUse } from "../tool-fs.ts";
import { underTurns, type WorkEntry } from "../work.ts";
import { getJson } from "./api.ts";
import { Record } from "./work-log.tsx";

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

/**
 * The toolbox, as a file browser over the tools: folders on the left, with what was used of them on this desk in any window;
 * on the right what was looked for and taken out, and run where no other window has it, under what each stretch of it was
 * for. calls: the toolbox's own; entries: the desk's. Picking a tool or a folder shows the calls of it, wherever they were made.
 */
export function Toolbox(props: { calls: readonly CallEntry[]; entries: readonly WorkEntry[] }) {
  const [dirs, setDirs] = createSignal<readonly ToolDir[]>([]);
  const [picked, setPicked] = createSignal<string | undefined>(undefined);
  const [wide, setWide] = createSignal<string | undefined>(undefined);
  let tree!: HTMLDivElement;
  let gone = false;
  onSettled(() => () => { gone = true; });

  const uses = createMemo(() => props.entries.flatMap((e) => (e.kind === "call" ? (e.use ?? []) : [])));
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
    return underTurns(props.entries, (e) => (p === undefined ? e.app === "tools" : e.use?.at.some((a) => a === p || a.startsWith(`${p}/`)) === true));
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
      <Record
        label="실행 기록"
        entries={shown()}
        head={<>
          <Show when={picked()}>{(p) => <p class="wk-only"><b>{p()}</b><button type="button" onClick={() => { setPicked(undefined); setWide(undefined); }}>도구함 기록 보기</button><Show when={about()}>{(a) => <span>{a()}</span>}</Show></p>}</Show>
          <Show when={shown().length === 0}><p class="wk-none">이 책상에서는 아직 안 썼어.</p></Show>
        </>}
        row={(e) => <Run entry={e()} pick={pick} />}
      />
    </div>
  );
}
