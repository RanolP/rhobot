// Composer extras for the chat textarea, ported from the classic CHAT_SCRIPT.
// Highlighting: markdown tokens and owner/repo mentions are styled in place through OpaqueRange
// (textarea.createValueRange, Chromium 152+) and the CSS Custom Highlight API. Elsewhere (Firefox, Safari) a backdrop
// div with the same box metrics sits under a transparent-text textarea and paints the same tokens as spans; there
// tokens do not nest (the first that claims a span of text wins). Code spans win: the other tokens inside them are not highlighted.
// Mentions: typing @ opens a list of the user's repos at the caret; picking one writes @owner/repo. A finished mention
// (a known repo) is removed whole by Backspace. Typing # does the same for threads (id or title), writing #<thread id>.

type Box = HTMLTextAreaElement & { createValueRange?: (s: number, e: number) => Range };

const HL: Record<string, RegExp> = {
  "hl-code": /```[\s\S]*?(?:```|$)|`[^`\n]+`/g,
  "hl-heading": /^#{1,6} .*$/gm,
  "hl-strong": /\*\*[^*\n]+\*\*/g,
  "hl-link": /\[[^\]\n]+\]\([^)\s]+\)|https?:\/\/[^\s)]+/g,
  "hl-repo": /(?<![\w@./-])@[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[\w.-]*[\w-]|(?<![\w&/#])#[0-9a-f]{8}(?![\w-])/g,
};

// Thread candidates for #-mentions: the sidebar's live then ended threads, re-read at most every 15 seconds.
type Cand = { insert: string; label: string; hint?: string };
let threads: { at: number; list: Cand[] } | null = null;
const loadThreads = async (): Promise<Cand[]> => {
  if (threads && Date.now() - threads.at < 15_000) return threads.list;
  type Row = { node: { id: string; title?: string; open: boolean } };
  type Side = { live?: Row[]; ended?: Row[] };
  const d: Side = await fetch("/api/sidebar").then((r): Promise<Side> | Side => (r.ok ? (r.json() as Promise<Side>) : {})).catch((): Side => ({}));
  const rows = [...(d.live ?? []), ...(d.ended ?? [])];
  const here = /^\/threads\/([^/]+)/.exec(location.pathname)?.[1];
  const list = rows.filter((r) => /^[0-9a-f]{8}$/.test(r.node.id) && r.node.id !== here)
    .map((r) => ({ insert: `#${r.node.id}`, label: `#${r.node.id}`, hint: `${r.node.title ?? ""}${r.node.open ? "" : " (ended)"}`.trim() }));
  threads = { at: Date.now(), list };
  return list;
};

let repos: string[] | null = null;
let reposLoading: Promise<string[]> | null = null;
const loadRepos = () =>
  reposLoading ??
  (reposLoading = fetch("/api/github/repos")
    .then((r) => (r.ok ? (r.json() as Promise<string[]>) : []))
    .catch(() => [] as string[])
    .then((list) => (repos = list)));
const known = (name: string) => !!repos && repos.some((r) => r.toLowerCase() === name.toLowerCase());
const escHl = (t: string) => t.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c] as string);

// Highlight registries are global to the document; one composer is mounted at a time.
let hls: Record<string, Highlight> | null = null;

export type Composer = {
  /** Re-paint after the value was set from code (a draft restored, the box cleared). */
  sync(): void;
  /** Handles keys for the mention list; true when it consumed the event. */
  keydown(e: KeyboardEvent): boolean;
  dispose(): void;
};

export function enhanceComposer(box: Box): Composer {
  const canHighlight = typeof box.createValueRange === "function" && typeof Highlight === "function" && !!(window.CSS && CSS.highlights);
  if (canHighlight && !hls) {
    hls = {};
    for (const k of Object.keys(HL)) CSS.highlights.set(k, (hls[k] = new Highlight()));
  }
  const cleanups: (() => void)[] = [];
  let back: HTMLDivElement | null = null;
  // The overflow scrollbar can appear or vanish on typing without the box resizing, which changes the textarea's
  // wrap width; the backdrop must be re-measured after every value change or its wraps drift from the caret.
  let refit = () => {};
  if (!canHighlight) {
    const wrap = document.createElement("div");
    wrap.className = "hl-wrap";
    const b = document.createElement("div");
    b.className = "hl-back";
    b.setAttribute("aria-hidden", "true");
    box.replaceWith(wrap);
    wrap.append(b, box);
    box.classList.add("hl-front");
    back = b;
    const COPY = ["fontFamily", "fontSize", "fontWeight", "fontStyle", "lineHeight", "letterSpacing", "wordSpacing", "tabSize", "textIndent", "textTransform", "boxSizing", "wordBreak", "overflowWrap", "fontKerning", "textRendering",
      "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth"] as const;
    const fit = () => {
      const cs = getComputedStyle(box);
      for (const p of COPY) (b.style as unknown as Record<string, string>)[p] = cs[p];
      const bar = box.offsetWidth - box.clientWidth - parseFloat(cs.borderLeftWidth) - parseFloat(cs.borderRightWidth);
      b.style.paddingRight = `${parseFloat(cs.paddingRight) + Math.max(0, bar)}px`;
      b.style.width = `${box.offsetWidth}px`;
      b.style.height = `${box.offsetHeight}px`;
      b.scrollTop = box.scrollTop;
    };
    fit();
    refit = () => { fit(); requestAnimationFrame(fit); };
    const ro = new ResizeObserver(fit);
    ro.observe(box);
    const onScroll = () => { b.scrollTop = box.scrollTop; };
    box.addEventListener("scroll", onScroll);
    cleanups.push(() => { ro.disconnect(); box.removeEventListener("scroll", onScroll); });
  }

  const highlight = () => {
    const v = box.value;
    const taken: [number, number][] = [];
    const spans: [number, number, string][] = [];
    for (const [k, re] of Object.entries(HL)) {
      if (hls && canHighlight) hls[k]?.clear();
      for (const m of v.matchAll(re)) {
        const s = m.index ?? 0;
        const e = s + m[0].length;
        if (e === s || taken.some(([a, b]) => s < b && a < e)) continue;
        if (canHighlight) {
          if (k === "hl-code" || k === "hl-link") taken.push([s, e]);
          try { hls?.[k]?.add(box.createValueRange!(s, e)); } catch {}
        } else {
          taken.push([s, e]);
          spans.push([s, e, k]);
        }
      }
    }
    if (!back) return;
    spans.sort((x, y) => x[0] - y[0]);
    let html = "";
    let at = 0;
    for (const [s, e, k] of spans) {
      html += `${escHl(v.slice(at, s))}<span class="${k}">${escHl(v.slice(s, e))}</span>`;
      at = e;
    }
    // The trailing space keeps a final newline as tall as it is in the textarea.
    back.innerHTML = `${html}${escHl(v.slice(at))} `;
    refit();
    back.scrollTop = box.scrollTop;
  };
  // Where a character of the box is on screen, read off the backdrop (no OpaqueRange there).
  const backRect = (i: number): DOMRect | null => {
    if (!back) return null;
    const w = document.createTreeWalker(back, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode() as Text | null; n; n = w.nextNode() as Text | null) {
      if (i < n.length) {
        const r = document.createRange();
        r.setStart(n, i);
        r.setEnd(n, i + 1);
        return r.getBoundingClientRect();
      }
      i -= n.length;
    }
    return null;
  };

  const pop = document.createElement("div");
  pop.id = "mention-pop";
  pop.hidden = true;
  document.body.append(pop);
  let pick = { start: -1, items: [] as Cand[], on: 0 };
  const closePop = () => {
    pop.hidden = true;
    pick = { start: -1, items: [], on: 0 };
  };
  // @ opens repos; # opens threads (a # after a word, &, / or another # is a fragment, an entity or a heading, not a mention).
  const mentionAtCaret = () => {
    if (box.selectionStart !== box.selectionEnd) return null;
    const before = box.value.slice(0, box.selectionStart);
    const m = /(?:^|[^\w@./-])@([\w.-]*(?:\/[\w.-]*)?)$/.exec(before);
    if (m) return { kind: "repo" as const, start: box.selectionStart - (m[1] ?? "").length - 1, query: m[1] ?? "" };
    const t = /(?:^|[^\w&/#])#([^\s#]*)$/.exec(before);
    return t ? { kind: "thread" as const, start: box.selectionStart - (t[1] ?? "").length - 1, query: t[1] ?? "" } : null;
  };
  const placePop = (start: number) => {
    let rect: DOMRect | null = null;
    if (typeof box.createValueRange === "function") {
      try { rect = box.createValueRange(start, start + 1).getBoundingClientRect(); } catch {}
    } else rect = backRect(start);
    if (!rect || (rect.width === 0 && rect.height === 0)) rect = box.getBoundingClientRect();
    pop.style.left = `${Math.max(4, Math.min(rect.left, innerWidth - pop.offsetWidth - 4))}px`;
    pop.style.bottom = `${innerHeight - rect.top + 4}px`;
  };
  const renderPop = () => {
    pop.replaceChildren(...pick.items.map((c, i) => {
      const row = document.createElement("div");
      row.textContent = c.label;
      if (c.hint) {
        const h = document.createElement("span");
        h.className = "hint";
        h.textContent = ` ${c.hint}`;
        h.style.opacity = "0.6";
        row.append(h);
      }
      if (i === pick.on) row.className = "on";
      row.addEventListener("mousedown", (e) => { e.preventDefault(); choose(i); });
      return row;
    }));
  };
  const updatePop = async () => {
    const at = mentionAtCaret();
    if (!at) return closePop();
    const repoList = at.kind === "repo" ? (repos ?? (await loadRepos())) : [];
    const threadList = at.kind === "thread" ? await loadThreads() : [];
    const again = mentionAtCaret();
    if (!again || again.start !== at.start || again.kind !== at.kind) return;
    const q = again.query.toLowerCase();
    const starts = (s: string | undefined) => Number((s ?? "").toLowerCase().startsWith(q));
    // Threads match on id or title, in the sidebar's order (live first); repos on name, prefix matches first.
    const items: Cand[] = at.kind === "thread"
      ? threadList.filter((c) => c.insert.slice(1).startsWith(q) || (c.hint ?? "").toLowerCase().includes(q)).slice(0, 8)
      : repoList.filter((r) => r.toLowerCase().includes(q))
          .sort((a, b) => starts(b) - starts(a) || starts(b.split("/")[1]) - starts(a.split("/")[1]))
          .slice(0, 8)
          .map((r) => ({ insert: `@${r}`, label: `@${r}` }));
    if (items.length === 0) return closePop();
    pick = { start: again.start, items, on: Math.min(pick.start === again.start ? pick.on : 0, items.length - 1) };
    renderPop();
    pop.hidden = false;
    placePop(again.start);
  };
  const choose = (i: number) => {
    const name = pick.items[i]?.insert;
    if (!name) return;
    const tail = box.value.slice(box.selectionStart);
    box.setRangeText(`${name}${/^\s/.test(tail) ? "" : " "}`, pick.start, box.selectionStart, "end");
    closePop();
    highlight();
    box.dispatchEvent(new Event("input", { bubbles: true }));
    box.focus();
  };

  const onInput = () => { highlight(); void updatePop(); };
  const onClick = () => void updatePop();
  const onBlur = () => setTimeout(closePop, 100);
  box.addEventListener("input", onInput);
  box.addEventListener("click", onClick);
  box.addEventListener("blur", onBlur);
  cleanups.push(() => {
    box.removeEventListener("input", onInput);
    box.removeEventListener("click", onClick);
    box.removeEventListener("blur", onBlur);
    pop.remove();
  });
  void loadRepos();
  highlight();

  return {
    sync() {
      highlight();
      closePop();
    },
    keydown(e) {
      if (!pop.hidden && !e.isComposing) {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          pick.on = (pick.on + (e.key === "ArrowDown" ? 1 : pick.items.length - 1)) % pick.items.length;
          renderPop();
          return true;
        }
        if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); choose(pick.on); return true; }
        if (e.key === "Escape") { e.preventDefault(); closePop(); return true; }
      }
      if (e.key === "Backspace" && !e.isComposing && box.selectionStart === box.selectionEnd) {
        const m = /(?:^|[^\w@./-])@([A-Za-z0-9][A-Za-z0-9-]*\/[\w.-]+)$/.exec(box.value.slice(0, box.selectionStart));
        if (m?.[1] && known(m[1])) {
          e.preventDefault();
          const end = box.selectionStart;
          box.setRangeText("", end - m[1].length - 1, end, "end");
          box.dispatchEvent(new Event("input", { bubbles: true }));
          closePop();
          return true;
        }
        const t = /(?:^|[^\w&/#])#([0-9a-f]{8})$/.exec(box.value.slice(0, box.selectionStart));
        if (t?.[1] && threads?.list.some((c) => c.insert === `#${t[1]}`)) {
          e.preventDefault();
          const end = box.selectionStart;
          box.setRangeText("", end - 9, end, "end");
          box.dispatchEvent(new Event("input", { bubbles: true }));
          closePop();
          return true;
        }
      }
      return false;
    },
    dispose() {
      for (const c of cleanups) c();
      if (hls) for (const h of Object.values(hls)) h.clear();
    },
  };
}
