import { createSignal, For, onSettled, Show } from "solid-js";
import { getJson } from "./api.ts";

/** One untriaged bookmark from the local copy (inboxBookmarks): ko is rhobot's Korean draft of a foreign post. */
type Bookmark = { id: string; url: string; author?: string; name?: string; date?: string; text: string; ko?: string };
type Page = { left: number; matched: number; rows: Bookmark[] };

const day = (d?: string): string => {
  const t = d ? new Date(d) : undefined;
  if (t === undefined || Number.isNaN(t.getTime())) return "";
  return t.getFullYear() === new Date().getFullYear() ? `${t.getMonth() + 1}/${t.getDate()}` : `${String(t.getFullYear()).slice(2)}/${t.getMonth() + 1}/${t.getDate()}`;
};
const nameOf = (b: Bookmark) => b.name || b.author || "?";

/**
 * X 북마크: the bookmarks still on X (not yet triaged into the wiki and news notes), read like a mail inbox: the list on
 * the left (search, sort, more on scroll), the post on the right with its Korean draft over the original. Same data as
 * the Telegram Mini App (relay /xb), read straight from the local copy.
 */
export function BookmarksView() {
  const [rows, setRows] = createSignal<Bookmark[]>([]);
  const [info, setInfo] = createSignal<{ left: number; matched: number } | undefined>();
  const [cur, setCur] = createSignal<Bookmark | undefined>();
  const [query, setQuery] = createSignal("");
  const [sort, setSort] = createSignal(localStorage.getItem("xb-sort") ?? "saved");
  const [busy, setBusy] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  let gen = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const load = async (reset: boolean) => {
    if (!reset && (busy() || (info() !== undefined && rows().length >= info()!.matched))) return;
    const mine = reset ? ++gen : gen;
    const offset = reset ? 0 : rows().length;
    setBusy(true);
    const page = await getJson<Page>(`/api/bookmarks?offset=${offset}&q=${encodeURIComponent(query())}&sort=${encodeURIComponent(sort())}`);
    if (mine !== gen) return;
    setBusy(false);
    setFailed(page === undefined);
    if (page === undefined) return;
    setInfo({ left: page.left, matched: page.matched });
    setRows(reset ? page.rows : [...rows(), ...page.rows]);
  };
  onSettled(() => {
    void load(true);
  });
  const onScroll = (e: Event) => {
    const el = e.currentTarget as HTMLElement;
    if (el.scrollTop + el.clientHeight > el.scrollHeight - 600) void load(false);
  };

  return (
    <main id="main" class="xb">
      <section class="xb-side" onScroll={onScroll}>
        <header>
          <h1>X 북마크</h1>
          <p class="meta">
            {failed() ? "북마크 사본을 못 읽었어." : info() === undefined ? "불러오는 중..." : query() ? `검색 결과 ${info()!.matched}개 · 남은 북마크 ${info()!.left}개` : `정리 안 된 북마크 ${info()!.left}개`}
          </p>
          <div class="xb-bar">
            <input
              type="search"
              placeholder="작성자·내용 검색"
              aria-label="검색"
              value={query()}
              onInput={(e) => {
                setQuery(e.currentTarget.value.trim());
                clearTimeout(timer);
                timer = setTimeout(() => void load(true), 300);
              }}
            />
            <select
              aria-label="정렬"
              value={sort()}
              onChange={(e) => {
                setSort(e.currentTarget.value);
                localStorage.setItem("xb-sort", e.currentTarget.value);
                void load(true);
              }}
            >
              <option value="saved">북마크한 순</option>
              <option value="new">최신 글</option>
              <option value="old">오래된 글</option>
              <option value="author">작성자</option>
            </select>
          </div>
        </header>
        <ul>
          <For each={rows()} keyed={(b: Bookmark) => b.id}>
            {(b) => (
              <li class={{ sel: cur()?.id === b().id }}>
                <button type="button" class="xb-row" onClick={() => setCur(b())}>
                  <span class="av">{Array.from(nameOf(b()))[0]?.toUpperCase()}</span>
                  <span class="bd">
                    <span class="top">
                      <span class="nm">{nameOf(b())}</span>
                      <span class="hd">@{b().author ?? ""}</span>
                      <span class="dt">{day(b().date)}</span>
                    </span>
                    <span class="tx">{b().ko || b().text}</span>
                  </span>
                </button>
              </li>
            )}
          </For>
        </ul>
        <p class="meta xb-st">{busy() ? "불러오는 중..." : info() !== undefined && rows().length >= info()!.matched ? (info()!.matched === 0 ? "맞는 북마크가 없어." : "끝이야.") : ""}</p>
      </section>
      <section class="xb-read">
        <Show when={cur()} keyed fallback={<p class="meta xb-empty">왼쪽에서 북마크를 골라 줘.</p>}>
          {(b: Bookmark) => (
            <article>
              <div class="rh">
                <span class="av">{Array.from(nameOf(b))[0]?.toUpperCase()}</span>
                <div>
                  <div class="rn">{nameOf(b)}</div>
                  <div class="meta">
                    @{b.author ?? ""}
                    {b.date ? ` · ${new Date(b.date).toLocaleString("ko-KR", { dateStyle: "medium", timeStyle: "short" })}` : ""}
                  </div>
                </div>
              </div>
              <div class="rb">{b.ko || b.text}</div>
              <Show when={b.ko}>
                <div class="meta">원문</div>
                <div class="orig">{b.text}</div>
              </Show>
              <a class="go" href={b.url || `https://x.com/${b.author ?? "i"}/status/${b.id}`} target="_blank" rel="noreferrer">
                X에서 열기
              </a>
            </article>
          )}
        </Show>
      </section>
    </main>
  );
}
