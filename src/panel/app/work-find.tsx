import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { findWins } from "../desk.ts";
import type { Win } from "../window-list.ts";

export type Found = { win: Win; name: string; icon: string; out: boolean; pinned: boolean };

const MAC = /Mac|iP/.test(navigator.platform);
export const FIND_KEY = MAC ? "⌘K" : "Ctrl+K";

/** Opens a window by its name, like Spotlight: every window there is, and which of them stay in the dock. opener: is given what opens it. */
export function WorkFind(props: { wins: readonly Found[]; opener: (open: () => void) => void; onOpen: (win: Win) => void; onPin: (win: Win, on: boolean) => void }) {
  let dialog!: HTMLDialogElement;
  let input!: HTMLInputElement;
  const [typed, setTyped] = createSignal("");
  const [at, setAt] = createSignal(0);
  const hits = createMemo(() => findWins(props.wins, typed()));
  const open = () => {
    input.value = "";
    setTyped("");
    setAt(0);
    dialog.showModal();
  };
  const pick = (win: Win) => {
    // First, as closing gives the focus back to where it was.
    dialog.close();
    props.onOpen(win);
  };
  const key = (e: KeyboardEvent) => {
    if (e.isComposing) return;
    const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    if (step !== 0 && hits().length > 0) setAt((at() + step + hits().length) % hits().length);
    else if (e.key === "Enter") {
      const hit = hits()[at()];
      if (hit) pick(hit.win);
    } else return;
    e.preventDefault();
  };
  onSettled(() => {
    props.opener(open);
    const shortcut = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== "k" || !(MAC ? e.metaKey : e.ctrlKey) || e.shiftKey || e.altKey) return;
      const up = document.querySelector("dialog[open]");
      if (up !== null && up !== dialog) return;
      e.preventDefault();
      if (up) dialog.close();
      else open();
    };
    document.addEventListener("keydown", shortcut);
    return () => document.removeEventListener("keydown", shortcut);
  });
  return (
    <dialog ref={dialog} class="win-find" aria-label="창 열기" onClick={(e) => { if (e.target === dialog) dialog.close(); }}>
      <div>
        <input ref={input} type="text" autofocus autocomplete="off" spellcheck={false} placeholder="열 창 이름" aria-label="열 창 이름" onInput={(e) => { setTyped(e.currentTarget.value); setAt(0); }} onKeyDown={key} />
        <ul>
          <For each={hits()} keyed={(w: Found) => w.win}>
            {(w, i) => (
              <li class={{ on: i() === at() }} onPointerMove={() => setAt(i())}>
                <button type="button" class="go" onClick={() => pick(w().win)}>
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={w().icon} /></svg>
                  <span>{w().name}</span>
                  <Show when={w().out}><small>열림</small></Show>
                </button>
                <button type="button" class="pin" aria-pressed={w().pinned ? "true" : "false"} aria-label={`${w().name} 독에 고정`} title={w().pinned ? "독에서 빼기" : "독에 고정"} onClick={() => props.onPin(w().win, !w().pinned)}>{w().pinned ? "고정됨" : "고정"}</button>
              </li>
            )}
          </For>
        </ul>
        <Show when={hits().length === 0}><p>그런 이름의 창이 없어</p></Show>
      </div>
    </dialog>
  );
}
