import { createSignal, For, onCleanup, Show } from "solid-js";
import type { NewsCard } from "../../news/cards.ts";
import { bookmarkTopic, setBookmarkTopic } from "./api.ts";

const when = (iso: string) => new Date(iso).toLocaleDateString("ko-KR", { timeZone: "Asia/Seoul", month: "long", day: "numeric", weekday: "short" });
const host = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
};

/**
 * A week's card news inside the message that brought it (src/news/cards.ts), one news item per card. All cards share one grid
 * cell, so the message is as tall as its tallest card and flipping never moves the conversation around it.
 */
export function CardDeck(props: { cards: NewsCard[] }) {
  const [at, setAt] = createSignal(0);
  const last = () => props.cards.length - 1;
  const go = (step: number) => setAt((n) => Math.max(0, Math.min(last(), n + step)));
  const ask = () => {
    const c = props.cards[at()];
    if (!c) return;
    setBookmarkTopic({ kind: "card", id: c.path, url: c.url ?? "", text: c.head });
    document.querySelector<HTMLElement>("#send .composer [contenteditable]")?.focus();
  };
  onCleanup(() => {
    if (bookmarkTopic()?.kind === "card") setBookmarkTopic(undefined);
  });
  let touch: { x: number; y: number } | undefined;
  return (
    <section
      class="cards"
      aria-label="주간 카드 뉴스"
      onKeyDown={(e) => {
        if (e.metaKey || e.ctrlKey || e.altKey || (e.key !== "ArrowRight" && e.key !== "ArrowLeft")) return;
        e.preventDefault();
        go(e.key === "ArrowRight" ? 1 : -1);
      }}
    >
      <header>
        <h2>주간 카드 뉴스</h2>
        <span class="meta" aria-live="polite">{at() + 1} / {props.cards.length}</span>
      </header>
      <div
        class="deck"
        onTouchStart={(e) => { const t = e.touches[0]; touch = t ? { x: t.clientX, y: t.clientY } : undefined; }}
        onTouchEnd={(e) => {
          const t = e.changedTouches[0];
          if (!touch || !t) return;
          const dx = t.clientX - touch.x;
          if (Math.abs(dx) < 50 || Math.abs(dx) < 1.5 * Math.abs(t.clientY - touch.y)) return;
          go(dx < 0 ? 1 : -1);
        }}
      >
        <For each={props.cards} keyed={false}>
          {(c, i) => (
            <article class={`card-news${i === at() ? "" : " off"}`}>
              <p class="card-top">{when(c().at)}</p>
              <h3>{c().head}</h3>
              <ul>
                <For each={c().points} keyed={false}>{(p) => <li>{p()}</li>}</For>
              </ul>
              <Show when={c().why}>{(w) => <p class="card-why">{w()}</p>}</Show>
              <div class="card-foot">
                <Show when={c().caveat}>{(w) => <span>{w()}</span>}</Show>
                <Show when={c().url}>{(u) => <a href={u()} target="_blank" rel="noopener noreferrer">{host(u())} ↗</a>}</Show>
              </div>
            </article>
          )}
        </For>
      </div>
      <div class="cards-nav">
        <button type="button" disabled={at() === 0} onClick={() => go(-1)}>이전</button>
        <button type="button" onClick={ask}>이 카드로 묻기</button>
        <button type="button" disabled={at() >= last()} onClick={() => go(1)}>다음</button>
      </div>
    </section>
  );
}
