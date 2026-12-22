import { createMemo, createSignal, For, onCleanup, onSettled, Show } from "solid-js";
import { getJson, onPage, setBookmarkTopic } from "./api.ts";
import { autolink } from "../format.ts";
import { linkNotes } from "../notes.ts";
import type { Note, NoteRow } from "../notes.ts";
import { markdown } from "../whats-new.ts";

const STEP = 100;
const folderOf = (path: string) => path.split("/")[0] ?? "";

/**
 * 노트: the wiki and notes rhobot keeps in the shared memory, read by both of us. A flat list, last edited first (one
 * folder or all), and the open note over the whole pane. The open note (and the part dragged over) rides on the next
 * message in the chat beside it, so "fix this part" needs no path; an edit rhobot makes shows on the page by itself.
 */
export function NotesView() {
  const [rows, setRows] = createSignal<NoteRow[] | undefined>();
  const [found, setFound] = createSignal<NoteRow[] | undefined>();
  const [failed, setFailed] = createSignal(false);
  const [query, setQuery] = createSignal("");
  const [folder, setFolder] = createSignal(localStorage.getItem("notes-folder") ?? "wiki");
  const [shown, setShown] = createSignal(STEP);
  const [cur, setCur] = createSignal<Note | undefined>();
  const [missing, setMissing] = createSignal<string | undefined>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let searches = 0;
  let wanted: string | undefined;
  let unfollow: (() => void) | undefined;
  let readPane: HTMLElement | undefined;

  const folders = createMemo(() => [...new Set((rows() ?? []).map((r) => folderOf(r.path)))].sort());
  const list = createMemo(() => (query() ? (found() ?? []) : (rows() ?? [])).filter((r) => folder() === "" || folderOf(r.path) === folder()));

  const loadList = async () => {
    const r = await getJson<{ rows: NoteRow[] }>("/api/notes");
    setFailed(r === undefined);
    if (r) setRows(r.rows);
  };
  const search = async (q: string) => {
    const mine = ++searches;
    const r = q ? await getJson<{ rows: NoteRow[] }>(`/api/notes?q=${encodeURIComponent(q)}`) : undefined;
    if (mine === searches) setFound(r?.rows);
  };
  const topic = (n: Note, quote?: string) => setBookmarkTopic({ kind: "note", id: n.path, url: "", text: n.title, ...(quote ? { quote } : {}) });
  const load = async (path: string, first: boolean) => {
    const n = await getJson<Note>(`/api/note?path=${encodeURIComponent(path)}`);
    if (wanted !== path) return;
    setMissing(n === undefined ? path : undefined);
    if (n === undefined) return;
    setCur(n);
    if (!first) return;
    topic(n);
    queueMicrotask(() => readPane?.scrollTo(0, 0));
  };
  const open = (path: string) => {
    wanted = path;
    localStorage.setItem("notes-open", path);
    void load(path, true);
    unfollow?.();
    unfollow = onPage(`notes/${path}`, () => void load(path, false));
  };
  const close = () => {
    wanted = undefined;
    unfollow?.();
    unfollow = undefined;
    localStorage.removeItem("notes-open");
    setCur(undefined);
    setMissing(undefined);
    setBookmarkTopic(undefined);
    void loadList();
  };
  onSettled(() => {
    void loadList();
    const last = localStorage.getItem("notes-open");
    if (last) open(last);
  });
  onCleanup(() => {
    clearTimeout(timer);
    unfollow?.();
    setBookmarkTopic(undefined);
  });

  const readSel = (el: HTMLElement, n: Note) => {
    const s = window.getSelection();
    const text = s?.toString().trim() ?? "";
    const inside = !!s && s.rangeCount > 0 && text !== "" && el.contains(s.getRangeAt(0).commonAncestorContainer);
    topic(n, inside ? text.slice(0, 600) : undefined);
  };
  const html = (n: Note) => {
    const known = new Set((rows() ?? []).map((r) => r.path));
    return linkNotes(autolink(markdown(n.body)), (p) => known.has(p));
  };
  const reading = () => cur() !== undefined || missing() !== undefined;

  return (
    <main id="main" class="xb notes">
      <section class="xb-side" hidden={reading()} onScroll={(e) => {
        const el = e.currentTarget;
        if (el.scrollTop + el.clientHeight > el.scrollHeight - 600 && shown() < list().length) setShown(shown() + STEP);
      }}>
        <header>
          <h1>노트</h1>
          <div class="xb-bar">
            <input
              type="search"
              placeholder="제목·본문 검색"
              aria-label="노트 검색"
              onInput={(e) => {
                const q = e.currentTarget.value.trim();
                clearTimeout(timer);
                timer = setTimeout(() => {
                  setFound(undefined);
                  setQuery(q);
                  setShown(STEP);
                  void search(q);
                }, 300);
              }}
            />
            <select
              aria-label="폴더"
              onChange={(e) => {
                setFolder(e.currentTarget.value);
                setShown(STEP);
                localStorage.setItem("notes-folder", e.currentTarget.value);
              }}
            >
              <option value="" selected={folder() === ""}>전체</option>
              <For each={folders()}>{(f: string) => <option value={f} selected={folder() === f}>{f}</option>}</For>
            </select>
          </div>
        </header>
        <ul>
          <For each={list().slice(0, shown())} keyed={(r: NoteRow) => r.path}>
            {(r) => (
              <li>
                <button type="button" class="xb-row" title={r().path} onClick={() => open(r().path)}>
                  <span class="bd">
                    <span class="top">
                      <span class="nm">{r().title}</span>
                      <span class="dt">{r().edited ?? ""}</span>
                    </span>
                    <Show when={r().description}>{(d) => <span class="tx">{d()}</span>}</Show>
                  </span>
                </button>
              </li>
            )}
          </For>
        </ul>
        <Show when={list().length === 0}>
          <p class="meta xb-st">{failed() ? "노트를 못 읽었어." : rows() === undefined || (query() && found() === undefined) ? "불러오는 중..." : query() ? "맞는 노트가 없어." : "노트가 없어."}</p>
        </Show>
      </section>
      <section class="xb-read" hidden={!reading()} ref={(el: HTMLElement) => { readPane = el; }}>
        <div class="note-top"><button type="button" class="quiet" onClick={close}>← 목록</button></div>
        <Show when={missing()}>{(p) => <p class="meta xb-st">{p()} 노트를 못 읽었어.</p>}</Show>
        <Show when={missing() === undefined && cur()} keyed>
          {(n: Note) => (
            <article
              onMouseUp={(e) => {
                const el = e.currentTarget;
                setTimeout(() => readSel(el, n), 0);
              }}
              onClick={(e) => {
                const to = (e.target as Element).closest("[data-note]")?.getAttribute("data-note");
                if (to) open(to);
              }}
            >
              <h1>{n.title}</h1>
              <p class="meta">{n.path}{n.edited ? ` · ${n.edited}` : ""}</p>
              <div class="news-body" innerHTML={html(n)} />
              <Show when={n.source}><details class="meta note-src"><summary>출처</summary>{n.source}</details></Show>
            </article>
          )}
        </Show>
      </section>
    </main>
  );
}
