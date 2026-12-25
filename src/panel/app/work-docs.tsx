import { type Component, createEffect, createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { autolink, emptyLine } from "../format.ts";
import { linkNotes, noteBlocks, noteHash, type NoteHit, type NotePage, shortTitle } from "../notes.ts";
import { inline, markdown } from "../whats-new.ts";
import { docRows, type DocRow, maskSecrets, type WorkEntry } from "../work.ts";
import { getJson } from "./api.ts";

type CallEntry = Extract<WorkEntry, { kind: "call" }>;
/** How many blocks of a document the window draws; the 노트 page has all of it. */
const BLOCKS = 80;
const FOLDER = "M3 6h6l2 2h10v11H3z";
const PAGE = "M6 3h8l4 4v14H6zM14 3v4h4";
const PEN = "M4 20h4L19 9l-4-4L4 16z";
const LENS = "M10.5 4a6.500 6.500 0 1 0 0 13 6.500 6.500 0 0 0 0-13M15.500 15.500L21 21";
const Mark = (props: { d: string }) => <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d={props.d} /></svg>;

type Got = { key: string; note?: NotePage; hits?: NoteHit[]; failed?: boolean };

/**
 * The memory window, as a file browser: the documents used on this desk in their folders, and the one rhobot has open (or
 * what its search finds). The user may open another; the next call takes the window back to what rhobot does.
 */
export function Docs(props: { calls: readonly CallEntry[]; more: boolean; older: () => void; say: Component<{ entry: CallEntry }> }) {
  const [picked, setPicked] = createSignal<{ after: string | undefined; doc: string } | undefined>(undefined);
  const [got, setGot] = createSignal<Got | undefined>(undefined);
  let tree!: HTMLDivElement;
  let page!: HTMLDivElement;
  let gone = false;
  onSettled(() => () => void (gone = true));

  const last = () => props.calls.at(-1);
  /** The last call that opened or looked for a document: it stays on the page through calls that do neither (a look into old chats). */
  const opened = () => props.calls.findLast((c) => c.doc !== undefined || c.find !== undefined);
  const mine = () => { const p = picked(); return p !== undefined && p.after === last()?.id ? p.doc : undefined; };
  /** What the page side shows. A string, so a log read again with nothing new in this window fetches nothing. */
  const want = createMemo(() => {
    const doc = mine() ?? opened()?.doc;
    return JSON.stringify(doc !== undefined ? { doc } : { find: opened()?.find });
  });
  const pick = (doc: string) => setPicked({ after: last()?.id, doc });
  let wanted = "";
  let latest = "";
  createEffect(
    // Read again once the call is back: a write shows its result.
    () => ({ key: want(), at: `${last()?.id}:${last()?.pending === true}` }),
    ({ key, at }) => {
      if (key === wanted && at === latest) return;
      const moved = key !== wanted;
      wanted = key;
      latest = at;
      const { doc, find } = JSON.parse(key) as { doc?: string; find?: string };
      void (async () => {
        const next: Got = { key };
        if (doc !== undefined) {
          const note = await getJson<NotePage>(`/api/note?peek=1&id=${encodeURIComponent(doc)}`);
          if (note) next.note = note;
        } else if (find !== undefined) {
          const r = await getJson<{ hits: NoteHit[] }>(`/api/notes?q=${encodeURIComponent(find)}`);
          next.hits = r?.hits ?? [];
          next.failed = r === undefined;
        }
        if (gone || wanted !== key) return;
        setGot(next);
        if (moved) queueMicrotask(() => page.scrollTo(0, 0));
      })();
    },
  );
  const shown = () => { const g = got(); return g?.key === want() ? g : undefined; };
  const note = () => shown()?.note;
  const here = () => note()?.id ?? mine() ?? opened()?.doc;
  const wrote = createMemo(() => new Set(props.calls.filter((c) => c.wrote).map((c) => c.doc)));
  const rows = createMemo(() => docRows([...props.calls.flatMap((c) => c.doc ?? []), ...(mine() !== undefined && note() ? [(note() as NotePage).id] : [])]));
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

  const blocks = createMemo(() => noteBlocks(note()?.body ?? "").filter((b) => !(b.from === 0 && b.text.startsWith("# "))));
  const html = (text: string, item: boolean) => { const t = maskSecrets(text); return linkNotes(autolink(item ? inline(t) : markdown(t)), note()?.links ?? {}); };
  /** A link to another document opens it here. */
  const onClick = (e: MouseEvent) => {
    const a = (e.target as Element).closest("a.note-link");
    if (!a) return;
    e.preventDefault();
    pick(decodeURIComponent((a.getAttribute("href") ?? "").slice(1)));
  };

  return (
    <div class="wk-docs">
      <div class="wk-body wk-tree" ref={tree} role="navigation" aria-label="쓴 문서">
        <p class="wk-find" title={props.calls.findLast((c) => c.find !== undefined)?.find}><Mark d={LENS} /><span>{props.calls.findLast((c) => c.find !== undefined)?.find ?? "검색"}</span></p>
        <For each={rows()} keyed={(r: DocRow) => r.id}>
          {(r) => (
            <Show when={r().doc} fallback={<p class="wk-row" style={{ "padding-left": `${r().depth * 11 + 6}px` }}><Mark d={FOLDER} /><span>{r().name}</span></p>}>
              <button type="button" class="wk-row" title={r().id} aria-current={r().id === here() ? "page" : undefined} style={{ "padding-left": `${r().depth * 11 + 6}px` }} onClick={() => pick(r().id)}>
                <Mark d={r().folder ? FOLDER : PAGE} /><span>{r().name}</span>
                <Show when={wrote().has(r().id)}><i title="고친 문서"><Mark d={PEN} /></i></Show>
              </button>
            </Show>
          )}
        </For>
        <Show when={props.more}><button type="button" class="wk-older" onClick={() => props.older()}>이전 기록 더 보기</button></Show>
      </div>
      <div class="wk-body wk-page" ref={page} tabindex="0" aria-label="펼친 문서" onClick={onClick}>
        <Show when={mine() === undefined && last()}>{(c) => <div class="wk-did"><props.say entry={c()} /></div>}</Show>
        <Show when={note()}>
          {(n) => (
            <article class="news-body">
              <h3 class="wk-title">{shortTitle(n().title)}</h3>
              <For each={blocks().slice(0, BLOCKS)}>
                {(b) => <div class={{ nb: true, li: b.kind === "item", done: b.done === true }} style={{ "--depth": String(b.depth) }}>
                  <Show when={b.kind === "item"}><span class="mk">{b.done !== undefined ? (b.done ? "☑" : "☐") : /\d/.test(b.mark) ? b.mark : "•"}</span></Show>
                  <div innerHTML={html(b.text, b.kind === "item")} />
                </div>}
              </For>
              <For each={n().children.slice(0, BLOCKS)}>
                {(c) => <button type="button" class="wk-row" title={c.id} onClick={() => pick(c.id)}><Mark d={c.kids ? FOLDER : PAGE} /><span>{shortTitle(c.title)}</span></button>}
              </For>
              <Show when={blocks().length > BLOCKS || n().children.length > BLOCKS}><p><a href={`/notes${noteHash(n())}`}>노트에서 끝까지 보기</a></p></Show>
            </article>
          )}
        </Show>
        <Show when={shown() !== undefined && note() === undefined && (mine() ?? opened()?.doc) !== undefined && !last()?.pending}><p class="wk-none">여기서는 펼쳐 볼 수 없는 문서야.</p></Show>
        <Show when={shown()?.hits}>
          {(hits) => (
            <Show when={hits().length > 0} fallback={<p class="wk-none">{emptyLine(shown()?.failed !== true, true, "맞는 문서가 없어.")}</p>}>
              <For each={hits().slice(0, 20)}>
                {(h) => <button type="button" class="wk-row wk-hit" title={h.id} onClick={() => pick(h.id)}><Mark d={PAGE} /><span>{shortTitle(h.title)}<small>{h.where}</small></span></button>}
              </For>
            </Show>
          )}
        </Show>
      </div>
    </div>
  );
}
