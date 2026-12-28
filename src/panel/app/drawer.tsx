import { createSignal, onSettled, Show } from "solid-js";
import { intent, pulled, staysOut } from "./drawer-drag.ts";
import { calls } from "./sidebar.tsx";

/**
 * On a phone's width the sidebar is a drawer over the page's left side (page.ts, max-width 640px): pulled out by a
 * finger going right, put back by one going left, by a tap beside it, by Escape or by following one of its links.
 * It follows the finger. On a wider page it stands beside the chat and none of this applies.
 */
const [out, setOut] = createSignal(false);
const narrow = matchMedia("(max-width:640px)");
const side = () => document.getElementById("side");

function show(open: boolean) {
  document.body.classList.toggle("side-open", open);
  setOut(open);
}

/** Whether a finger that came down here has a use of its own for going right: dragging a thing, or scrolling something back. */
function taken(from: EventTarget | null): boolean {
  for (let el = from instanceof Element ? from : null; el !== null && el !== document.body; el = el.parentElement) {
    if (el.id === "side" || el.classList.contains("side-edge")) return false;
    if (el.matches("dialog,video,canvas,iframe,input,select,textarea")) return true;
    const css = getComputedStyle(el);
    if (css.touchAction === "none") return true;
    if (el.scrollLeft > 0 && /auto|scroll/.test(css.overflowX)) return true;
  }
  return false;
}

function install(scrim: () => HTMLElement | undefined): () => void {
  type Pull = { id: number; x: number; y: number; open: boolean; width: number; on: boolean; at: number; last: number; speed: number };
  let pull: Pull | undefined;
  const drop = () => {
    document.body.classList.remove("side-drag");
    side()?.style.removeProperty("transform");
    scrim()?.style.removeProperty("opacity");
    pull = undefined;
  };
  const start = (e: TouchEvent) => {
    // A second finger is a pinch, not a pull.
    if (e.touches.length > 1) return drop();
    const t = e.touches[0];
    if (t === undefined || !narrow.matches || taken(e.target) || getSelection()?.isCollapsed === false) return;
    pull = { id: t.identifier, x: t.clientX, y: t.clientY, open: out(), width: side()?.offsetWidth ?? 0, on: false, at: e.timeStamp, last: t.clientX, speed: 0 };
  };
  const move = (e: TouchEvent) => {
    const t = [...e.changedTouches].find((c) => c.identifier === pull?.id);
    if (pull === undefined || t === undefined) return;
    if (!pull.on) {
      const does = intent(t.clientX - pull.x, t.clientY - pull.y, pull.open);
      if (does === undefined) return;
      // The browser is already scrolling with this finger when the move cannot be cancelled.
      if (does === "other" || !e.cancelable) return drop();
      pull.on = true;
      document.body.classList.add("side-drag");
    }
    if (e.cancelable) e.preventDefault();
    const ms = e.timeStamp - pull.at;
    if (ms > 0) pull.speed = (t.clientX - pull.last) / ms;
    pull.at = e.timeStamp;
    pull.last = t.clientX;
    const x = pulled(t.clientX - pull.x, pull.open, pull.width);
    side()?.style.setProperty("transform", `translateX(${x - pull.width}px)`);
    scrim()?.style.setProperty("opacity", String(x / pull.width));
  };
  const end = (e: TouchEvent) => {
    const p = pull;
    if (p === undefined || ![...e.changedTouches].some((c) => c.identifier === p.id)) return;
    drop();
    // A finger that rested before letting go did not flick.
    if (p.on) show(staysOut(pulled(p.last - p.x, p.open, p.width), p.width, e.timeStamp - p.at > 100 ? 0 : p.speed));
  };
  const click = (e: MouseEvent) => {
    if (out() && (e.target as Element | null)?.closest?.("#side a[href]")) show(false);
  };
  const key = (e: KeyboardEvent) => {
    if (e.key === "Escape" && out()) show(false);
  };
  // Out of the narrow layout the drawer is the plain sidebar again.
  const widened = () => {
    drop();
    show(false);
  };
  document.addEventListener("touchstart", start, { passive: true });
  document.addEventListener("touchmove", move, { passive: false });
  document.addEventListener("touchend", end);
  document.addEventListener("touchcancel", drop);
  document.addEventListener("click", click);
  document.addEventListener("keydown", key);
  narrow.addEventListener("change", widened);
  return () => {
    document.removeEventListener("touchstart", start);
    document.removeEventListener("touchmove", move);
    document.removeEventListener("touchend", end);
    document.removeEventListener("touchcancel", drop);
    document.removeEventListener("click", click);
    document.removeEventListener("keydown", key);
    narrow.removeEventListener("change", widened);
  };
}

/** What lies around the drawer: the shade over the page beside it, and the page's left edge, which a finger can pull from where the page itself takes every drag (the canvas). */
export function DrawerEdge() {
  let scrim: HTMLElement | undefined;
  onSettled(() => install(() => scrim));
  return (
    <>
      <div class="side-edge" aria-hidden="true" />
      <div class="side-scrim" aria-hidden="true" ref={(el: HTMLElement) => { scrim = el; }} onClick={() => show(false)} />
    </>
  );
}

/** Opens the drawer without a pull. The dot says another conversation has something for the user. */
export function DrawerToggle() {
  return (
    <button type="button" class="side-toggle" aria-label="메뉴" title="메뉴" aria-controls="side" aria-expanded={out() ? "true" : "false"} onClick={() => show(!out())}>
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16" /></svg>
      <Show when={calls()}><i role="img" aria-label="다른 대화에 볼 것이 있음" /></Show>
    </button>
  );
}
