import { createEffect, createMemo, createSignal, For, onCleanup, onSettled, Show } from "solid-js";
import { bookmarkTopic, getJson, onPage, post, setBookmarkTopic, tellLine } from "./api.ts";
import { BlockEditor, type Leave } from "./note-edit.tsx";
import { autolink, emptyLine } from "../format.ts";
import { bareMark, linkNotes, nextMark, type NoteBlock, noteBlocks, noteHash, type NoteHit, type NoteNode, type NotePage, notePaths, type NoteRef, shortTitle } from "../notes.ts";
import { inline, markdown } from "../whats-new.ts";

/** How many documents a folder shows before 더 보기. */
const STEP = 50;
/** Under this width the tree lies over the page instead of beside it. */
const NARROW = 620;

/** The document in the address: its uuid, or its place in the tree (#wiki/asset-gen/3d). The path stays that of the conversation whose canvas the window is on. */
const idInHash = () => {
  try {
    return decodeURIComponent(location.hash.slice(1));
  } catch {
    return "";
  }
};

/** Lucide's marks (ISC). */
const ICON = {
  chevron: ["m9 18 6-6-6-6"],
  page: ["M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z", "M14 2v4a2 2 0 0 0 2 2h4", "M16 13H8", "M16 17H8", "M10 9H8"],
  plus: ["M5 12h14", "M12 5v14"],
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
type Tree = { here: () => string; open: () => string[]; kids: () => Record<string, NoteNode[]>; toggle: (id: string) => void; adding: () => string | undefined; setAdding: (id: string | undefined) => void; add: (parent: string, title: string) => void };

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
        <a role="treeitem" aria-level={props.depth + 1} aria-expanded={props.node.kids ? (isOpen() ? "true" : "false") : undefined} aria-selected={isHere() ? "true" : "false"} data-id={props.node.id} href={noteHash(props.node)} title={props.node.title}>
          {shortTitle(props.node.title)}
        </a>
        <button type="button" tabindex="-1" class="nt-ic nt-add" title="이 안에 새 문서" aria-label={`${props.node.title} 안에 새 문서`} onClick={() => props.tree.setAdding(props.node.id)}><Icon d={ICON.plus} /></button>
      </div>
      <Show when={props.tree.adding() === props.node.id}>
        <div class="nt-row" style={{ "padding-left": `${(props.depth + 1) * 14 + 4}px` }}>
          <span class="nt-ic"><Icon d={ICON.page} /></span>
          <BlockEditor single class="nt-name" value="" placeholder="새 문서 제목" label="새 문서 제목" leave={(title, next) => {
            props.tree.setAdding(undefined);
            if (next.to === "down" && title.trim() !== "") props.tree.add(props.node.id, title.trim());
          }} />
        </div>
      </Show>
      <Show when={isOpen()}>
        <ul role="group">
          <Nodes nodes={props.tree.kids()[props.node.id]} depth={props.depth + 1} tree={props.tree} />
        </ul>
      </Show>
    </li>
  );
}

/**
 * The block being written: from is where it starts in the text (-1: a new block of an empty document); after: a new block
 * behind that one; value: what the editor opens with; title: the document's title instead.
 */
type Writing = { from: number; after: boolean; value: string; caret?: number; title?: true };
/** One change of the open document's text, sent as the part it replaces, so it never writes over what changed elsewhere. */
type Change = { at: number; old: string; text: string };

const titled = (b: NoteBlock) => b.from === 0 && b.text.startsWith("# ");
const headingOf = (b: NoteBlock) => /^(#{1,4})\s+(.*)$/.exec(b.text);

/**
 * 노트: the wiki and notes rhobot keeps in the shared memory as a tree of documents, read by both of us (after Notion:
 * documents inside documents, folded in the side list; the place of the open one above it; its headings at the right
 * edge). The part dragged over rides on the next message said on its canvas, with its document, so "fix this
 * part" needs no path; a document merely open does not. What rhobot writes shows in the tree and on the page by itself. A click on a block writes in it
 * where it stands; each block is saved as it is left, as a change of that part alone.
 */
export function NotesView() {
  const stored = localStorage.getItem("notes-tree");
  let opened = stored === null ? ["wiki"] : stored.split("\n").filter((x) => x !== "");
  const [open, setOpen] = createSignal<string[]>(opened);
  const [kids, setKids] = createSignal<Record<string, NoteNode[]>>({});
  const [failed, setFailed] = createSignal(false);
  const [query, setQuery] = createSignal("");
  const [hits, setHits] = createSignal<NoteHit[] | undefined>();
  /** The last search could not be read. */
  const [unsearched, setUnsearched] = createSignal(false);
  const [here, setHere] = createSignal("");
  const [page, setPage] = createSignal<NotePage | undefined>();
  const [missing, setMissing] = createSignal(false);
  const [side, setSide] = createSignal(true);
  const [heading, setHeading] = createSignal(0);
  const [writing, setWriting] = createSignal<Writing | undefined>();
  const [adding, setAdding] = createSignal<string | undefined>();
  const [lost, setLost] = createSignal<string | undefined>();
  // What the handlers work on: a signal set in a handler reads as its old value until the handler ends.
  let doc: NotePage | undefined;
  let now: Writing | undefined;
  let undo: Change[] = [];
  let sending: Promise<void> = Promise.resolve();
  let unsent = 0;
  let stale = false;
  let fresh: string | undefined;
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
  const setDoc = (n: NotePage | undefined) => {
    doc = n;
    setPage(n);
  };
  const write = (w: Writing | undefined) => {
    now = w;
    setWriting(w);
    if (w === undefined && stale && unsent === 0) void load(wanted, false);
  };
  /** Marks the open document in the tree, where it is now, with the documents above it open. Its address is its uuid. */
  let placed = "";
  const place = (n: NotePage | undefined, first: boolean) => {
    const id = n?.id ?? "";
    if (n?.uuid !== undefined && idInHash() !== n.uuid) history.replaceState(null, "", noteHash(n));
    if (n?.uuid !== undefined) localStorage.setItem("notes-open", n.uuid);
    if (!first && id === placed) return;
    placed = id;
    setHere(id);
    const above = (n?.crumbs ?? []).map((c) => c.id).filter((x) => !opened.includes(x));
    if (above.length > 0) keepOpen([...opened, ...above]);
    for (const x of above) void loadKids(x);
  };
  /** Reads the document again, but never under the user's writing: then it waits until that is saved and left. */
  const load = async (id: string, first: boolean) => {
    const held = () => !first && (now !== undefined || unsent > 0);
    if (held()) return void (stale = true);
    const n = await getJson<NotePage>(`/api/note?id=${encodeURIComponent(id)}`);
    if (wanted !== id) return;
    if (held()) return void (stale = true);
    stale = false;
    setMissing(n === undefined);
    setDoc(n);
    place(n, first);
    if (!first) return;
    undo = [];
    setHeading(0);
    queueMicrotask(() => pane?.scrollTo(0, 0));
    if (n && fresh === id) startEnd();
    fresh = undefined;
  };
  /** Sends in order; the page already shows the change. What cannot be saved is handed back to the user, not dropped. */
  const send = (id: string, body: object, text: string) => {
    unsent++;
    sending = sending.then(async () => {
      const res = await post("/api/note", { id, ...body }).catch(() => undefined);
      unsent--;
      if (!res?.ok) {
        stale = true;
        undo = [];
        setLost(text);
        toast(res?.status === 409 ? "그사이 이 부분이 바뀌어서 저장하지 못했어. 쓴 글은 위에 남겨 뒀어." : "저장하지 못했어. 쓴 글은 위에 남겨 뒀어.");
      }
      if (now === undefined && unsent === 0) void load(wanted, false);
      else stale = true;
    });
  };
  const change = (c: Change, undoing = false) => {
    if (!doc || c.old === c.text) return;
    setDoc({ ...doc, body: (doc.body.slice(0, c.at) + c.text + doc.body.slice(c.at + c.old.length)).trim() });
    if (!undoing) undo.push({ at: c.at, old: c.text, text: c.old });
    send(doc.uuid ?? doc.id, c, c.text);
  };
  const all = () => noteBlocks(doc?.body ?? "");
  const source = (b: NoteBlock) => (doc as NotePage).body.slice(b.from, b.to);
  const startAt = (b: NoteBlock | undefined, caret?: number) => write(b && !titled(b) ? { from: b.from, after: false, value: source(b), ...(caret === undefined ? {} : { caret }) } : undefined);
  /** A new block at the end of the document. */
  const startEnd = () => write({ from: all().at(-1)?.from ?? -1, after: true, value: "" });
  const leave = (w: Writing, text: string, next: Leave) => {
    if (w !== now || !doc) return;
    if (w.title) {
      const title = text.trim();
      if (title !== "" && title !== doc.title) {
        setDoc({ ...doc, title });
        send(doc.uuid ?? doc.id, { title }, title);
        for (const x of ["", ...opened]) void sending.then(() => loadKids(x));
      }
      return next.to === "down" ? (all().length > 0 ? write(undefined) : startEnd()) : write(undefined);
    }
    const blocks = all();
    const i = blocks.findIndex((b) => b.from === w.from);
    const b = blocks[i];
    const clean = bareMark(text) ? "" : text.replace(/\s+$/, "");
    // The rest of a split block goes with it in one change, and the writing goes on in front of it.
    const mark = next.to === "new" ? nextMark(clean) : "";
    const gap = mark === "" ? "\n\n" : "\n";
    const rest = next.to === "new" ? next.rest.replace(/^ +/, "") : "";
    const whole = rest === "" ? clean : `${clean}${gap}${mark}${rest}`;
    let start = b?.from ?? 0;
    if (w.after && whole !== "") {
      const src = b ? source(b) : "";
      const sep = b === undefined ? "" : nextMark(src) !== "" && nextMark(whole) !== "" ? "\n" : "\n\n";
      start = b ? b.from + src.length + sep.length : 0;
      change({ at: b?.from ?? 0, old: src, text: `${src}${sep}${whole}` });
    } else if (!w.after && b && whole === "") {
      // The block goes with the blank lines between it and its neighbour, which stays in the change so an undo has a place to land.
      const near = blocks[i - 1] ?? blocks[i + 1];
      const from = Math.min(b.from, near?.from ?? b.from);
      change({ at: from, old: doc.body.slice(from, Math.max(b.to, near?.to ?? b.to)), text: near ? source(near) : "" });
    } else if (!w.after && b) change({ at: b.from, old: source(b), text: whole });
    if (next.to === "none") return write(undefined);
    if (next.to === "up") return startAt(blocks[w.after ? i : i - 1]);
    const after = all();
    const at = after.findIndex((x) => x.from === start);
    if (next.to === "down") return startAt(after[(w.after && whole === "" ? i : at) + 1], 0);
    if (rest !== "") return startAt(after[at + 1], mark.length);
    write({ from: whole === "" ? w.from : start, after: true, value: mark });
  };
  const add = async (parent: string, title: string) => {
    const res = await post("/api/note", { id: parent, title, inside: true }).catch(() => undefined);
    if (!res?.ok) return toast("문서를 만들지 못했어.");
    const { id } = (await res.json()) as { id: string };
    fresh = id;
    if (!opened.includes(parent)) keepOpen([...opened, parent]);
    for (const x of ["", ...opened]) void loadKids(x);
    location.hash = noteHash({ id });
  };
  /** A click on a block writes in it, at the letter clicked; a drag, a link or a button stays what it is. */
  const onClick = (e: MouseEvent) => {
    const t = e.target as Element;
    const s = window.getSelection();
    if (!doc || t.closest("a,button,input,textarea,summary,.nt-src,.nt-sub") || (s && !s.isCollapsed)) return;
    if (t.closest("h1")) return write({ from: 0, after: false, value: doc.title, title: true });
    const from = t.closest("[data-b]")?.getAttribute("data-b");
    if (from === undefined || from === null) return;
    const b = all().find((x) => x.from === Number(from));
    if (!b) return;
    const near = (s?.anchorNode?.textContent ?? "").slice(Math.max(0, (s?.anchorOffset ?? 0) - 16), s?.anchorOffset ?? 0);
    const at = near === "" ? -1 : source(b).indexOf(near);
    startAt(b, at === -1 ? undefined : at + near.length);
  };
  const onUndo = (e: KeyboardEvent) => {
    // The canvas's slips take it first, when the keyboard is on them.
    if (e.defaultPrevented || e.key !== "z" || e.shiftKey || !(e.metaKey || e.ctrlKey) || now || (document.activeElement as HTMLElement | null)?.closest("input,textarea,[contenteditable]")) return;
    const c = undo.pop();
    if (!c) return;
    e.preventDefault();
    change(c, true);
  };
  const show = (id: string) => {
    if (id === "" || id === wanted) return;
    wanted = id;
    now = undefined;
    setWriting(undefined);
    localStorage.setItem("notes-open", id);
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
    if (mine !== searches) return;
    setUnsearched(q !== "" && r === undefined);
    setHits(r?.hits);
  };
  onSettled(() => {
    for (const x of ["", ...opened]) void loadKids(x);
    const go = () => show(idInHash());
    addEventListener("hashchange", go);
    addEventListener("popstate", go);
    addEventListener("keydown", onUndo);
    if (idInHash() === "") history.replaceState(null, "", noteHash({ id: localStorage.getItem("notes-open") || "wiki" }));
    go();
    return () => {
      removeEventListener("hashchange", go);
      removeEventListener("popstate", go);
      removeEventListener("keydown", onUndo);
    };
  });
  onCleanup(() => {
    clearTimeout(timer);
    unfollow?.();
    detach();
    // The document's address goes with its window: a reload would else look for it on a canvas without one.
    if (location.hash !== "") history.replaceState(null, "", location.pathname + location.search);
  });

  createEffect(() => { const n = page(); return n && shortTitle(n.title); }, (line) => tellLine("notes", line));
  // A text that opens with its own "# title" says the page's title twice: that line is left out.
  const blocks = createMemo(() => noteBlocks(page()?.body ?? "").filter((b) => !titled(b)));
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

  /** Takes the dragged part off the next message; what another window put there stays. */
  const detach = () => {
    if (bookmarkTopic()?.kind === "note") setBookmarkTopic(undefined);
  };
  const readSel = (el: HTMLElement) => {
    const n = page();
    if (!n) return;
    const s = window.getSelection();
    const text = s?.toString().trim() ?? "";
    const inside = !!s && s.rangeCount > 0 && text !== "" && el.contains(s.getRangeAt(0).commonAncestorContainer);
    if (inside) setBookmarkTopic({ kind: "note", id: n.file ?? `${n.id}/`, url: "", text: shortTitle(n.title), quote: text.slice(0, 600) });
    else detach();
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
  const tree: Tree = { here, open, kids, toggle, adding, setAdding, add: (parent, title) => void add(parent, title) };
  const editor = (w: Writing) => <BlockEditor value={w.value} {...(w.caret === undefined ? {} : { caret: w.caret })} label="블록 고치기" placeholder="글을 쓰면 돼. # 제목, - 목록, [ ] 할 일" leave={(text, next) => leave(w, text, next)} />;
  /** The new block being written behind this one. */
  const behind = (from: number) => {
    const w = writing();
    return w?.after && w.from === from ? w : undefined;
  };
  const inside = (from: number) => {
    const w = writing();
    return w && !w.after && !w.title && w.from === from ? w : undefined;
  };

  return (
    <div class={{ nt: true, "no-side": !side() }} ref={(el: HTMLElement) => { root = el; }}>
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
              setUnsearched(false);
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
                  <a class={{ on: here() === h().id }} href={noteHash(h())} title={h().title}>
                    <span>{shortTitle(h().title)}</span>
                    <small>{h().where}</small>
                  </a>
                </li>
              )}
            </For>
          </ul>
        </Show>
        <Show when={query() ? (hits()?.length ?? 0) === 0 : failed()}>
          <p class="meta">{query() ? emptyLine(hits() !== undefined, unsearched(), "맞는 문서가 없어.") : "문서를 못 읽었어."}</p>
        </Show>
      </div>
      <div class="nt-page">
        <header class="nt-bar">
          <button type="button" class="nt-ic" aria-label={side() ? "문서 트리 접기" : "문서 트리 펴기"} aria-expanded={side() ? "true" : "false"} onClick={() => setSide(!side())}><Icon d={ICON.side} /></button>
          <div role="navigation" class="nt-crumbs" aria-label="위치">
            <For each={page()?.crumbs ?? []} keyed={(c: NoteRef) => c.id}>
              {(c) => <><a href={noteHash(c())} title={c().title}>{shortTitle(c().title)}</a><i aria-hidden="true">/</i></>}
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
          <Show when={lost()}>{(text) => <div class="nt-lost"><b>저장하지 못한 글</b><button type="button" class="quiet" onClick={() => setLost(undefined)}>지우기</button><pre>{text()}</pre></div>}</Show>
          <Show when={missing()}><p class="nt-none">이 문서는 없어. 지워졌거나 옮겨졌어.</p></Show>
          <Show when={page()}>
            {(p) => (
              <article
                onClick={onClick}
                onMouseUp={(e) => {
                  const el = e.currentTarget;
                  setTimeout(() => readSel(el), 0);
                }}
              >
                <Show
                  when={writing()?.title === true && writing()}
                  keyed
                  fallback={<h1>{shortTitle(p().title)}<Show when={p().title !== shortTitle(p().title)}><small>{p().title.slice(shortTitle(p().title).length).trim()}</small></Show></h1>}
                >
                  {(w: Writing) => <BlockEditor single class="nt-edit nt-title" value={w.value} label="문서 제목" leave={(text, next) => leave(w, text, next)} />}
                </Show>
                <div class="nt-body news-body">
                  <For each={blocks()} keyed={(b: NoteBlock) => `${b.from}:${b.text}`}>
                    {(b) => (
                      <>
                        <Show
                          when={inside(b().from)}
                          keyed
                          fallback={
                            <Show when={b().kind === "item"} fallback={<div class="nb" data-b={b().from} data-h={headingOf(b()) ? "" : undefined} innerHTML={html(b())} />}>
                              <div class={{ nb: true, li: true, done: b().done === true }} data-b={b().from} style={{ "--depth": String(b().depth) }}>
                                <span class="mk">
                                  {b().done !== undefined ? <input type="checkbox" checked={b().done === true} aria-label={b().text.slice(0, 80)} onChange={() => { const src = source(b()); change({ at: b().from, old: src, text: src.replace(/\[([ xX])\]/, (_, x: string) => (x === " " ? "[x]" : "[ ]")) }); }} /> : /\d/.test(b().mark) ? b().mark : ["•", "◦", "▪"][b().depth % 3]}
                                </span>
                                <div innerHTML={html(b())} />
                              </div>
                            </Show>
                          }
                        >
                          {editor}
                        </Show>
                        <Show when={behind(b().from)} keyed>{editor}</Show>
                      </>
                    )}
                  </For>
                  {/* A document with nothing shown yet: its first block. */}
                  <Show when={blocks().length === 0 && writing()?.after === true && writing()} keyed>{editor}</Show>
                  <button type="button" class="nt-end" onClick={startEnd}>{blocks().length === 0 && writing() === undefined ? "눌러서 쓰거나, 아래 입력창에서 써 달라고 해." : ""}<span class="sr">끝에 쓰기</span></button>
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
    </div>
  );
}

/** The documents inside the open one, listed at its end. */
function Subs(props: { nodes: NoteNode[] }) {
  const [shown, setShown] = createSignal(STEP);
  return (
    <>
      <For each={props.nodes.slice(0, shown())} keyed={(n: NoteNode) => n.id}>
        {(n) => <li><a href={noteHash(n())}><Icon d={ICON.page} /><span>{n().title}</span></a></li>}
      </For>
      <Show when={props.nodes.length > shown()}>
        <li><button type="button" class="nt-more" onClick={() => setShown(shown() + STEP * 2)}>더 보기 ({props.nodes.length - shown()})</button></li>
      </Show>
    </>
  );
}
