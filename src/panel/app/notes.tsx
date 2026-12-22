import { createMemo, createSignal, For, onCleanup, onSettled, Show } from "solid-js";
import { getJson, onPage, setBookmarkTopic } from "./api.ts";
import { autolink } from "../format.ts";
import { linkNotes, type NoteBlock, noteBlocks, type NoteHit, type NoteNode, type NotePage, notePaths, shortTitle } from "../notes.ts";
import { inline, markdown } from "../whats-new.ts";

/** How many documents a folder shows before 더 보기. */
const STEP = 50;
/** Under this width the tree lies over the page instead of beside it. */
const NARROW = 620;

/** The document in the address: #wiki/asset-gen/3d. The view's own path stays, so a channel keeps its chat beside it. */
const idInHash = () => {
  try {
    return decodeURIComponent(location.hash.slice(1));
  } catch {
    return "";
  }
};
const hashOf = (id: string) => `#${encodeURI(id)}`;

/** Lucide's marks (ISC). */
const ICON = {
  chevron: ["m9 18 6-6-6-6"],
  page: ["M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z", "M14 2v4a2 2 0 0 0 2 2h4", "M16 13H8", "M16 17H8", "M10 9H8"],
  side: ["M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z", "M9 3v18"],
};
function Icon(props: { d: string[] }) {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <For each={props.d}>{(d) => <path d={d} />}</For>
    </svg>
  );
}

/** What the rows of the tree share. */
type Tree = { here: () => string; open: () => string[]; kids: () => Record<string, NoteNode[]>; toggle: (id: string) => void };

/** Documents in a list, the first STEP of them and more on demand. */
function Nodes(props: { nodes: NoteNode[] | undefined; depth: number; tree: Tree }) {
  const [shown, setShown] = createSignal(STEP);
  return (
    <>
      <For each={(props.nodes ?? []).slice(0, shown())} keyed={(n: NoteNode) => n.id}>
        {(n) => <TreeRow node={n()} depth={props.depth} tree={props.tree} />}
      </For>
      <Show when={(props.nodes?.length ?? 0) > shown()}>
        <li role="none">
          <button type="button" class="nt-more" style={{ "padding-left": `${props.depth * 14 + 32}px` }} onClick={() => setShown(shown() + STEP * 2)}>더 보기 ({(props.nodes?.length ?? 0) - shown()})</button>
        </li>
      </Show>
    </>
  );
}

function TreeRow(props: { node: NoteNode; depth: number; tree: Tree }) {
  const isOpen = () => props.node.kids && props.tree.open().includes(props.node.id);
  const isHere = () => props.tree.here() === props.node.id;
  return (
    <li role="none">
      <div class={{ "nt-row": true, on: isHere() }} style={{ "padding-left": `${props.depth * 14 + 4}px` }}>
        <Show when={props.node.kids} fallback={<span class="nt-ic"><Icon d={ICON.page} /></span>}>
          <button type="button" tabindex="-1" class={{ "nt-ic": true, "nt-chev": true, open: isOpen() }} aria-label={`${props.node.title} ${isOpen() ? "접기" : "펼치기"}`} onClick={() => props.tree.toggle(props.node.id)}>
            <Icon d={ICON.chevron} />
          </button>
        </Show>
        <a role="treeitem" aria-level={props.depth + 1} aria-expanded={props.node.kids ? (isOpen() ? "true" : "false") : undefined} aria-selected={isHere() ? "true" : "false"} data-id={props.node.id} href={hashOf(props.node.id)} title={props.node.title}>
          {shortTitle(props.node.title)}
        </a>
      </div>
      <Show when={isOpen()}>
        <ul role="group">
          <Nodes nodes={props.tree.kids()[props.node.id]} depth={props.depth + 1} tree={props.tree} />
        </ul>
      </Show>
    </li>
  );
}

const headingOf = (b: NoteBlock) => /^(#{1,4})\s+(.*)$/.exec(b.text);

/**
 * 노트: the wiki and notes rhobot keeps in the shared memory as a tree of documents, read by both of us (after Notion:
 * documents inside documents, folded in the side list; the place of the open one above it; its headings at the right
 * edge). The open document (and the part dragged over) rides on the next message in the chat beside it, so "fix this
 * part" needs no path; what rhobot writes shows in the tree and on the page by itself.
 */
export function NotesView() {
  const stored = localStorage.getItem("notes-tree");
  let opened = stored === null ? ["wiki"] : stored.split("\n").filter((x) => x !== "");
  const [open, setOpen] = createSignal<string[]>(opened);
  const [kids, setKids] = createSignal<Record<string, NoteNode[]>>({});
  const [failed, setFailed] = createSignal(false);
  const [query, setQuery] = createSignal("");
  const [hits, setHits] = createSignal<NoteHit[] | undefined>();
  const [here, setHere] = createSignal("");
  const [page, setPage] = createSignal<NotePage | undefined>();
  const [missing, setMissing] = createSignal(false);
  const [side, setSide] = createSignal(true);
  const [heading, setHeading] = createSignal(0);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let searches = 0;
  let wanted = "";
  let unfollow: (() => void) | undefined;
  let root: HTMLElement | undefined;
  let pane: HTMLElement | undefined;

  const loadKids = async (id: string) => {
    const r = await getJson<{ nodes: NoteNode[] }>(`/api/notes?id=${encodeURIComponent(id)}`);
    if (id === "") setFailed(r === undefined);
    if (r) setKids((k) => ({ ...k, [id]: r.nodes }));
  };
  const keepOpen = (ids: string[]) => {
    opened = ids;
    setOpen(ids);
    localStorage.setItem("notes-tree", ids.join("\n"));
  };
  const toggle = (id: string) => {
    if (opened.includes(id)) return keepOpen(opened.filter((x) => x !== id));
    keepOpen([...opened, id]);
    void loadKids(id);
  };
  const topic = (n: NotePage, quote?: string) => setBookmarkTopic({ kind: "note", id: n.file ?? `${n.id}/`, url: "", text: shortTitle(n.title), ...(quote ? { quote } : {}) });
  const load = async (id: string, first: boolean) => {
    const n = await getJson<NotePage>(`/api/note?id=${encodeURIComponent(id)}`);
    if (wanted !== id) return;
    setMissing(n === undefined);
    setPage(n);
    if (!first) return;
    if (n) topic(n);
    setHeading(0);
    queueMicrotask(() => pane?.scrollTo(0, 0));
  };
  const show = (id: string) => {
    if (id === "" || id === wanted) return;
    wanted = id;
    setHere(id);
    localStorage.setItem("notes-open", id);
    // The documents above it open, so the tree shows where it is.
    const above = id.split("/").slice(1).map((_, i) => id.split("/").slice(0, i + 1).join("/")).filter((x) => !opened.includes(x));
    if (above.length > 0) keepOpen([...opened, ...above]);
    for (const x of above) void loadKids(x);
    if ((root?.clientWidth ?? NARROW) < NARROW) setSide(false);
    void load(id, true);
    unfollow?.();
    unfollow = onPage(`notes/${id}`, () => {
      void load(id, false);
      for (const x of ["", ...opened]) void loadKids(x);
    });
  };
  const search = async (q: string) => {
    const mine = ++searches;
    const r = q ? await getJson<{ hits: NoteHit[] }>(`/api/notes?q=${encodeURIComponent(q)}`) : undefined;
    if (mine === searches) setHits(q ? (r?.hits ?? []) : undefined);
  };
  onSettled(() => {
    for (const x of ["", ...opened]) void loadKids(x);
    const go = () => show(idInHash());
    addEventListener("hashchange", go);
    addEventListener("popstate", go);
    if (idInHash() === "") history.replaceState(null, "", hashOf(localStorage.getItem("notes-open")?.replace(/(?:\/index)?\.md$/, "") || "wiki"));
    go();
    return () => {
      removeEventListener("hashchange", go);
      removeEventListener("popstate", go);
    };
  });
  onCleanup(() => {
    clearTimeout(timer);
    unfollow?.();
    setBookmarkTopic(undefined);
  });

  // A text that opens with its own "# title" says the page's title twice: that line is left out.
  const blocks = createMemo(() => noteBlocks(page()?.body ?? "").filter((b) => b.from > 0 || !b.text.startsWith("# ")));
  const heads = createMemo(() => blocks().flatMap((b) => {
    const h = headingOf(b);
    return h ? [{ from: b.from, level: (h[1] as string).length, text: (h[2] as string).replace(/[*`]/g, "") }] : [];
  }));
  const top = createMemo(() => Math.min(...heads().map((h) => h.level)));
  const html = (b: NoteBlock) => linkNotes(autolink(b.kind === "item" ? inline(b.text) : markdown(b.text)), page()?.links ?? {});
  /** The documents under this one that its text does not already link. */
  const rest = createMemo(() => {
    const p = page();
    if (!p) return [];
    const linked = new Set(notePaths(p.body).map((x) => p.links[x]?.id));
    return p.children.filter((c) => !linked.has(c.id));
  });

  const readSel = (el: HTMLElement) => {
    const n = page();
    if (!n) return;
    const s = window.getSelection();
    const text = s?.toString().trim() ?? "";
    const inside = !!s && s.rangeCount > 0 && text !== "" && el.contains(s.getRangeAt(0).commonAncestorContainer);
    topic(n, inside ? text.slice(0, 600) : undefined);
  };
  const headEls = () => [...(pane?.querySelectorAll<HTMLElement>("[data-h]") ?? [])];
  /** The arrow keys of a tree: up and down over the shown rows, right opens a document, left closes it or goes to the one above. */
  const onKey = (e: KeyboardEvent & { currentTarget: HTMLElement }) => {
    const rows = [...e.currentTarget.querySelectorAll<HTMLElement>("a[data-id]")];
    const at = rows.indexOf(document.activeElement as HTMLElement);
    if (at < 0) return;
    const id = rows[at]?.dataset["id"] as string;
    const state = rows[at]?.getAttribute("aria-expanded");
    if (e.key === "ArrowDown") rows[at + 1]?.focus();
    else if (e.key === "ArrowUp") rows[at - 1]?.focus();
    else if (e.key === "ArrowRight" && state === "false") toggle(id);
    else if (e.key === "ArrowLeft" && state === "true") toggle(id);
    else if (e.key === "ArrowLeft") rows.find((r) => r.dataset["id"] === id.split("/").slice(0, -1).join("/"))?.focus();
    else return;
    e.preventDefault();
  };
  const tree: Tree = { here, open, kids, toggle };

  return (
    <main id="main" class={{ nt: true, "no-side": !side() }} ref={(el: HTMLElement) => { root = el; }}>
      <div role="navigation" class="nt-side" aria-label="문서">
        <input
          type="search"
          placeholder="검색"
          aria-label="문서 검색"
          onInput={(e) => {
            const q = e.currentTarget.value.trim();
            clearTimeout(timer);
            timer = setTimeout(() => {
              setHits(undefined);
              setQuery(q);
              void search(q);
            }, 250);
          }}
        />
        <Show
          when={query()}
          fallback={
            <ul role="tree" aria-label="문서 트리" onKeyDown={onKey}>
              <Nodes nodes={kids()[""]} depth={0} tree={tree} />
            </ul>
          }
        >
          <ul class="nt-hits">
            <For each={hits() ?? []} keyed={(h: NoteHit) => h.id}>
              {(h) => (
                <li>
                  <a class={{ on: here() === h().id }} href={hashOf(h().id)} title={h().title}>
                    <span>{shortTitle(h().title)}</span>
                    <small>{h().where}</small>
                  </a>
                </li>
              )}
            </For>
          </ul>
        </Show>
        <Show when={query() ? (hits()?.length ?? 0) === 0 : failed()}>
          <p class="meta">{query() ? (hits() === undefined ? "찾는 중..." : "맞는 문서가 없어.") : "문서를 못 읽었어."}</p>
        </Show>
      </div>
      <div class="nt-page">
        <header class="nt-bar">
          <button type="button" class="nt-ic" aria-label={side() ? "문서 트리 접기" : "문서 트리 펴기"} aria-expanded={side() ? "true" : "false"} onClick={() => setSide(!side())}><Icon d={ICON.side} /></button>
          <div role="navigation" class="nt-crumbs" aria-label="위치">
            <For each={page()?.crumbs ?? []} keyed={(c: { id: string }) => c.id}>
              {(c) => <><a href={hashOf(c().id)} title={c().title}>{shortTitle(c().title)}</a><i aria-hidden="true">/</i></>}
            </For>
            <span aria-current="page">{shortTitle(page()?.title ?? "")}</span>
          </div>
          <Show when={page()?.edited}>{(at) => <span class="nt-at">{at()} 수정</span>}</Show>
        </header>
        <div
          class="nt-scroll"
          ref={(el: HTMLElement) => { pane = el; }}
          onScroll={(e) => {
            const line = e.currentTarget.getBoundingClientRect().top + 80;
            setHeading(Math.max(0, headEls().findLastIndex((h) => h.getBoundingClientRect().top < line)));
          }}
        >
          <Show when={missing()}><p class="nt-none">이 문서는 없어. 지워졌거나 옮겨졌어.</p></Show>
          <Show when={page()}>
            {(p) => (
              <article
                onMouseUp={(e) => {
                  const el = e.currentTarget;
                  setTimeout(() => readSel(el), 0);
                }}
              >
                <h1>{shortTitle(p().title)}<Show when={p().title !== shortTitle(p().title)}><small>{p().title.slice(shortTitle(p().title).length).trim()}</small></Show></h1>
                <div class="nt-body news-body">
                  <For each={blocks()} keyed={(b: NoteBlock) => `${b.from}:${b.text}`}>
                    {(b) => (
                      <Show when={b().kind === "item"} fallback={<div class="nb" data-h={headingOf(b()) ? "" : undefined} innerHTML={html(b())} />}>
                        <div class={{ nb: true, li: true, done: b().done === true }} style={{ "--depth": String(b().depth) }}>
                          <span class="mk">
                            {b().done !== undefined ? <input type="checkbox" checked={b().done === true} disabled aria-label="할 일" /> : /\d/.test(b().mark) ? b().mark : ["•", "◦", "▪"][b().depth % 3]}
                          </span>
                          <div innerHTML={html(b())} />
                        </div>
                      </Show>
                    )}
                  </For>
                </div>
                <Show when={rest().length > 0}>
                  <ul class="nt-sub" aria-label="하위 문서">
                    <Subs nodes={rest()} />
                  </ul>
                </Show>
                <Show when={p().source}>{(s) => <details class="meta nt-src"><summary>출처</summary>{s()}</details>}</Show>
              </article>
            )}
          </Show>
        </div>
        <Show when={heads().length > 2}>
          <div role="navigation" class="nt-toc" aria-label="목차">
            <div class="lines" aria-hidden="true"><For each={heads().slice(0, 40)}>{(h, i) => <i class={{ on: i() === heading() }} style={{ width: `${Math.max(6, 16 - (h.level - top()) * 5)}px` }} />}</For></div>
            <div class="list">
              <For each={heads()}>
                {(h, i) => <button type="button" class={{ on: i() === heading() }} style={{ "padding-left": `${(h.level - top()) * 12 + 8}px` }} onClick={() => headEls()[i()]?.scrollIntoView({ block: "start" })}>{h.text}</button>}
              </For>
            </div>
          </div>
        </Show>
      </div>
    </main>
  );
}

/** The documents inside the open one, listed at its end. */
function Subs(props: { nodes: NoteNode[] }) {
  const [shown, setShown] = createSignal(STEP);
  return (
    <>
      <For each={props.nodes.slice(0, shown())} keyed={(n: NoteNode) => n.id}>
        {(n) => <li><a href={hashOf(n().id)}><Icon d={ICON.page} /><span>{n().title}</span></a></li>}
      </For>
      <Show when={props.nodes.length > shown()}>
        <li><button type="button" class="nt-more" onClick={() => setShown(shown() + STEP * 2)}>더 보기 ({props.nodes.length - shown()})</button></li>
      </Show>
    </>
  );
}
