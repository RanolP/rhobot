import { createMemo, createSignal, For, onCleanup, onSettled, Show } from "solid-js";
import { getJson, on, post, setBookmarkTopic } from "./api.ts";

type Card = { path: string; at: string; head: string; points: string[]; why?: string; caveat?: string; url?: string; read: boolean };
type Filter = "unread" | "all";

const when = (iso: string) => new Date(iso).toLocaleDateString("ko-KR", { month: "long", day: "numeric", weekday: "short" });
const host = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
};
const typing = (e: KeyboardEvent) => (e.target as Element | null)?.closest?.("input, textarea, select, [contenteditable], .cm-editor") != null;

/**
 * 카드 뉴스: the important news notes as a deck, one item per card (src/news/cards.ts writes them). Moving past a card reads it;
 * "안 읽음으로 두기" moves on and leaves it for later. The deck is fixed while it is flipped through, so a card does not
 * vanish the moment it is read; new ones join at its end. The card on screen is the context of the chat it is in.
 * inline: drawn as the last thing in a conversation's log instead of as a page. onFill: the first cards are about to be drawn.
 */
export function CardsView(props: { inline?: boolean; onFill?: () => void }) {
  const [cards, setCards] = createSignal<Card[] | undefined>();
  const [failed, setFailed] = createSignal(false);
  const [filter, setFilter] = createSignal<Filter>("unread");
  const [deck, setDeck] = createSignal<string[]>([]);
  const [at, setAt] = createSignal(0);
  const byPath = createMemo(() => new Map((cards() ?? []).map((c) => [c.path, c])));
  const current = createMemo(() => byPath().get(deck()[at()] ?? ""));
  const left = createMemo(() => (cards() ?? []).filter((c) => !c.read).length);
  const show = (c: Card | undefined) => setBookmarkTopic(c ? { kind: "card", id: c.path, url: c.url ?? "", text: c.head } : undefined);

  const deal = (list: Card[], f: Filter) => {
    const next = list.filter((c) => f === "all" || !c.read);
    setFilter(f);
    setDeck(next.map((c) => c.path));
    setAt(0);
    show(next[0]);
  };
  let dealt = false;
  const load = async () => {
    const r = await getJson<{ cards: Card[] }>("/api/cards");
    setFailed(r === undefined);
    if (!r) return;
    if (!dealt) props.onFill?.();
    setCards(r.cards);
    if (!dealt) {
      dealt = true;
      return deal(r.cards, r.cards.some((c) => !c.read) ? "unread" : "all");
    }
    const have = new Set(deck());
    const known = new Set(r.cards.map((c) => c.path));
    const kept = deck().filter((p) => known.has(p));
    const fresh = r.cards.filter((c) => !c.read && !have.has(c.path)).map((c) => c.path);
    if (fresh.length > 0 || kept.length < have.size) setDeck([...kept, ...fresh]);
  };

  const mark = async (path: string, read: boolean) => {
    const set = (value: boolean) => setCards((list) => list?.map((c) => (c.path === path ? { ...c, read: value } : c)));
    set(read);
    const res = await post("/api/cards/read", { id: path, read }).catch(() => undefined);
    if (res?.ok) return;
    set(!read);
    toast("읽음 표시를 저장하지 못했어.");
  };
  const go = (to: number) => {
    const n = Math.max(0, Math.min(deck().length, to));
    setAt(n);
    show(byPath().get(deck()[n] ?? ""));
  };
  const next = () => {
    const c = current();
    if (!c) return;
    if (!c.read) void mark(c.path, true);
    go(at() + 1);
  };
  const later = () => {
    const c = current();
    if (!c) return;
    if (c.read) void mark(c.path, false);
    go(at() + 1);
  };

  let touch: { x: number; y: number } | undefined;
  onSettled(() => {
    void load();
    // The sidebar push carries how many cards are unread: the deck is read again when that differs from what is shown.
    const stop = on("sidebar", (d) => {
      const n = (d as { cards?: number }).cards;
      if (dealt && n !== undefined && n !== left()) void load();
    });
    const key = (e: KeyboardEvent) => {
      if (typing(e) || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "ArrowRight") next();
      else if (e.key === "ArrowLeft") go(at() - 1);
      else if (e.key === "u") later();
      else return;
      e.preventDefault();
    };
    document.addEventListener("keydown", key);
    return () => {
      stop();
      document.removeEventListener("keydown", key);
    };
  });
  onCleanup(() => setBookmarkTopic(undefined));

  const body = () => (
    <>
      <header>
        {props.inline ? <h2>카드 뉴스</h2> : <h1>카드 뉴스</h1>}
        <div class="cards-tabs" role="group" aria-label="보여 줄 카드">
          <button type="button" aria-pressed={filter() === "unread" ? "true" : "false"} onClick={() => deal(cards() ?? [], "unread")}>안 읽음 {left()}</button>
          <button type="button" aria-pressed={filter() === "all" ? "true" : "false"} onClick={() => deal(cards() ?? [], "all")}>전체 {cards()?.length ?? 0}</button>
        </div>
      </header>
      <Show when={cards() !== undefined} fallback={failed() ? <p class="cards-end">카드를 못 읽었어.</p> : <div class="card-news skel" aria-label="카드 불러오는 중" />}>
        <Show
          when={current()}
          fallback={
            <div class="cards-end">
              <p>{(cards() ?? []).length === 0 ? "지금 꼭 볼 소식은 없어." : left() === 0 ? "다 봤어." : `안 읽음으로 둔 카드가 ${left()}장 있어.`}</p>
              <Show when={left() > 0}>
                <button type="button" onClick={() => deal(cards() ?? [], "unread")}>남긴 카드 보기</button>
              </Show>
            </div>
          }
        >
          {(c) => (
            <article
              class="card-news"
              aria-live="polite"
              onTouchStart={(e) => { const t = e.touches[0]; touch = t ? { x: t.clientX, y: t.clientY } : undefined; }}
              onTouchEnd={(e) => {
                const t = e.changedTouches[0];
                if (!touch || !t) return;
                const dx = t.clientX - touch.x;
                if (Math.abs(dx) < 50 || Math.abs(dx) < 1.5 * Math.abs(t.clientY - touch.y)) return;
                if (dx < 0) next();
                else go(at() - 1);
              }}
            >
              <p class="card-top"><span>{when(c().at)}</span><span>{at() + 1} / {deck().length}{c().read ? " · 읽음" : ""}</span></p>
              <h2>{c().head}</h2>
              <ul>
                <For each={c().points}>{(p) => <li>{p}</li>}</For>
              </ul>
              <Show when={c().why}>{(w) => <p class="card-why">{w()}</p>}</Show>
              <div class="card-foot">
                <Show when={c().caveat}>{(w) => <span>{w()}</span>}</Show>
                <Show when={c().url}>{(u) => <a href={u()} target="_blank" rel="noopener noreferrer">{host(u())} ↗</a>}</Show>
              </div>
            </article>
          )}
        </Show>
        <Show when={deck().length > 0}>
          <div class="cards-nav">
            <button type="button" disabled={at() === 0} title="←" onClick={() => go(at() - 1)}>이전</button>
            <button type="button" disabled={current() === undefined} title="u" onClick={later}>안 읽음으로 두기</button>
            <button type="button" class="primary" disabled={current() === undefined} title="→" onClick={next}>다음</button>
          </div>
        </Show>
      </Show>
    </>
  );
  return props.inline ? <section class="cards inline" aria-label="카드 뉴스">{body()}</section> : <main id="main" class="cards">{body()}</main>;
}
