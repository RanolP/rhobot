// Feedforward in the composer: when the typing pauses, the words the assistant would have to guess about get a dotted
// underline; pointing at one (or Mod-. from the keyboard) opens a small control, and the answer is written into the message
// right after the words, in parentheses. Everything the assistant will read is in the text; an ignored underline sends nothing.

import { EditorSelection, type Extension, Prec, StateEffect, StateField } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, keymap, layer, RectangleMarker, showTooltip, type Tooltip, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { type Hint, hintRanges } from "../feedforward.ts";

/** How long the typing rests before the text is read. */
const PAUSE = 600;
const MIN_TEXT = 8;
const MAX_TEXT = 2000;

type Mark = { from: number; to: number; hint: Hint };
export const setHints = StateEffect.define<Mark[]>();
/** Opens the control of the mark starting there; undefined closes it. focus: put the keyboard in it. */
const openHint = StateEffect.define<{ from: number; focus?: boolean } | undefined>();

export const marksOf = (deco: DecorationSet): Mark[] => {
  const out: Mark[] = [];
  for (const it = deco.iter(); it.value !== null; it.next()) out.push({ from: it.from, to: it.to, hint: it.value.spec.hint as Hint });
  return out;
};

type Shown = { deco: DecorationSet; open?: Tooltip };
export const hintField = StateField.define<Shown>({
  create: () => ({ deco: Decoration.none }),
  update(value, tr) {
    let { deco, open } = value;
    if (tr.docChanged) {
      // A mark lives as long as its words: editing them drops it, typing elsewhere moves it.
      deco = deco.map(tr.changes).update({ filter: (from, to, d) => tr.newDoc.sliceString(from, to) === (d.spec.hint as Hint).quote });
      open = undefined;
    }
    for (const e of tr.effects) {
      if (e.is(setHints)) {
        deco = Decoration.set(e.value.map((m) => Decoration.mark({ hint: m.hint }).range(m.from, m.to)), true);
      } else if (e.is(openHint)) {
        const mark = e.value === undefined ? undefined : marksOf(deco).find((m) => m.from === e.value?.from);
        open = mark && { pos: mark.from, above: true, create: (view) => card(view, mark, e.value?.focus === true) };
      }
    }
    return deco === value.deco && open === value.open ? value : { deco, ...(open ? { open } : {}) };
  },
  provide: (f) => showTooltip.from(f, (v) => v.open ?? null),
});

// The underlines are drawn over the text, not as decorations in it: the editor leaves the text node an IME is composing in
// alone, and a Korean message stays in composition on its last syllable for as long as the typing rests, so none would show.
const underlines = layer({
  above: true,
  class: "cm-hints",
  update: (u) => u.docChanged || u.startState.field(hintField).deco !== u.state.field(hintField).deco,
  markers: (view) => marksOf(view.state.field(hintField).deco).flatMap((m) => RectangleMarker.forRange(view, `cm-hint cm-hint-at-${m.from}`, EditorSelection.range(m.from, m.to))),
});
/** The mark whose underlined words are under the pointer. */
const markAt = (view: EditorView, { clientX: x, clientY: y }: MouseEvent): Mark | undefined =>
  marksOf(view.state.field(hintField).deco).find((m) =>
    [...view.dom.querySelectorAll(`.cm-hint-at-${m.from}`)].some((e) => {
      const r = e.getBoundingClientRect();
      return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    }));

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
};
const button = (text: string, run: () => void, cls = "") => {
  const b = el("button", cls, text);
  b.type = "button";
  // The caret stays in the text.
  b.addEventListener("mousedown", (e) => e.preventDefault());
  b.addEventListener("click", run);
  return b;
};

/** The words the user settled or waved off in this message: they are not marked again. */
const settled = new WeakMap<EditorView, Set<string>>();
const settle = (view: EditorView, { from, to, hint }: Mark, value?: string) => {
  settled.get(view)?.add(hint.quote);
  const rest = marksOf(view.state.field(hintField).deco).filter((m) => m.from !== from);
  if (value === undefined) {
    view.dispatch({ effects: [setHints.of(rest), openHint.of(undefined)] });
  } else {
    const insert = `(${value})`;
    const { head } = view.state.selection.main;
    const move = (m: Mark) => (m.from >= to ? { ...m, from: m.from + insert.length, to: m.to + insert.length } : m);
    view.dispatch({ changes: { from: to, insert }, selection: { anchor: head >= to ? head + insert.length : head }, effects: setHints.of(rest.map(move)), userEvent: "input.hint" });
  }
  view.focus();
};

/** The control under a marked word. */
function card(view: EditorView, mark: Mark, focus: boolean) {
  const { hint } = mark;
  const dom = el("div", "cm-hint-card");
  dom.setAttribute("role", "dialog");
  dom.setAttribute("aria-label", hint.ask);
  const top = el("div", "cm-hint-top");
  const leave = button("✕", () => settle(view, mark), "cm-hint-x");
  leave.title = "표시 지우기";
  leave.setAttribute("aria-label", "표시 지우기");
  top.append(el("span", "", hint.ask), leave);
  const body = el("div", "cm-hint-body");
  let apply: (() => void) | undefined;
  const guessTag = () => el("small", "", "짐작");
  if (hint.ui === "choice") {
    hint.options.forEach((o, i) => {
      const b = button(o, () => settle(view, mark, o));
      if (i === hint.guess) b.append(guessTag());
      body.append(b);
    });
  } else if (hint.ui === "many") {
    const picked = new Set<string>();
    const done = button("넣기", () => apply?.(), "cm-hint-done");
    done.disabled = true;
    apply = () => {
      if (picked.size > 0) settle(view, mark, hint.options.filter((o) => picked.has(o)).join(", "));
    };
    hint.options.forEach((o, i) => {
      const b = button(o, () => {
        if (!picked.delete(o)) picked.add(o);
        b.setAttribute("aria-pressed", String(picked.has(o)));
        done.disabled = picked.size === 0;
      });
      b.setAttribute("aria-pressed", "false");
      if (i === hint.guess) b.append(guessTag());
      body.append(b);
    });
    body.append(done);
  } else {
    const input = el("input");
    input.setAttribute("aria-label", hint.ask);
    if (hint.ui === "scale") {
      const value = () => hint.options[Number(input.value)] ?? "";
      const now = el("output");
      input.type = "range";
      input.min = "0";
      input.max = String(hint.options.length - 1);
      input.value = String(hint.guess ?? Math.floor(hint.options.length / 2));
      const show = () => {
        now.textContent = value();
        input.setAttribute("aria-valuetext", value());
      };
      input.addEventListener("input", show);
      show();
      apply = () => settle(view, mark, value());
      body.append(input, now);
    } else {
      input.type = "date";
      apply = () => {
        if (input.value) settle(view, mark, input.value);
      };
      body.append(input);
    }
    body.append(button("넣기", () => apply?.(), "cm-hint-done"));
  }
  dom.append(top, body);
  dom.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      view.dispatch({ effects: openHint.of(undefined) });
      view.focus();
    } else if (e.key === "Enter" && e.target instanceof HTMLInputElement) {
      // The card sits inside the send form: Enter here answers the card, it must not send the message.
      e.preventDefault();
      apply?.();
    }
  });
  return { dom, mount: () => void (focus && dom.querySelector<HTMLElement>(".cm-hint-body button,.cm-hint-body input")?.focus()) };
}

const hintTheme = EditorView.theme({
  ".cm-hints": { pointerEvents: "none" },
  ".cm-hint": { boxSizing: "border-box", borderBottom: "2px dotted var(--muted)" },
  ".cm-tooltip.cm-hint-card": { border: "1px solid var(--border-strong)", borderRadius: "var(--radius)", background: "var(--surface)", color: "var(--text)", boxShadow: "var(--shadow)" },
  ".cm-hint-card": { padding: ".5rem .6rem", maxWidth: "min(22rem, calc(100vw - 2rem))", fontSize: "13px", boxSizing: "border-box" },
  ".cm-hint-top": { display: "flex", justifyContent: "space-between", alignItems: "center", gap: ".5rem", marginBottom: ".35rem", color: "var(--muted)" },
  ".cm-hint-body": { display: "flex", flexWrap: "wrap", alignItems: "center", gap: ".35rem" },
  ".cm-hint-card button": { minWidth: "0", padding: ".2rem .6rem", font: "inherit", border: "1px solid var(--border-strong)", borderRadius: "var(--radius-sm)", background: "transparent", color: "var(--text)", cursor: "pointer" },
  ".cm-hint-card button:hover, .cm-hint-card button:focus-visible": { borderColor: "var(--accent)" },
  ".cm-hint-card button[aria-pressed=true], .cm-hint-card button.cm-hint-done:not(:disabled)": { background: "var(--accent)", borderColor: "var(--accent)", color: "#fff" },
  ".cm-hint-card button:disabled": { opacity: ".5", cursor: "default" },
  ".cm-hint-card button.cm-hint-x": { border: "0", padding: "0 .25rem", color: "var(--muted)" },
  ".cm-hint-card small": { marginLeft: ".35rem", fontSize: "11px", opacity: ".65" },
  ".cm-hint-card input": { font: "inherit" },
  ".cm-hint-card input[type=range]": { flex: "1", minWidth: "8rem", padding: "0" },
});

/** ask: reads the text typed so far and says which of its words are open; it must not throw for a text with none. */
export function feedforward(ask: (text: string) => Promise<Hint[]>): Extension {
  const plugin = ViewPlugin.fromClass(
    class {
      readonly view: EditorView;
      readonly settled = new Set<string>();
      timer: ReturnType<typeof setTimeout> | undefined;
      hover: ReturnType<typeof setTimeout> | undefined;
      /** Moves with every edit: an answer about an older text is dropped. */
      rev = 0;
      constructor(view: EditorView) {
        this.view = view;
        settled.set(view, this.settled);
      }
      update(u: ViewUpdate) {
        if (!u.docChanged) return;
        this.rev++;
        clearTimeout(this.timer);
        clearTimeout(this.hover);
        if (u.state.doc.toString().trim() === "") return this.settled.clear();
        // Only typing asks: a draft put back or the box cleared after a send does not.
        if (u.transactions.some((t) => t.isUserEvent("input") || t.isUserEvent("delete"))) this.timer = setTimeout(() => void this.read(), PAUSE);
      }
      async read() {
        const text = this.view.state.doc.toString();
        const size = text.trim().length;
        if (size < MIN_TEXT || size > MAX_TEXT || text.startsWith("/")) return;
        const rev = this.rev;
        const hints = await ask(text).catch(() => []);
        if (rev !== this.rev) return;
        this.view.dispatch({ effects: setHints.of(hintRanges(text, hints).filter((m) => !this.settled.has(m.hint.quote))) });
      }
      /** Opens (or with undefined closes) a control after a moment, so passing over a word does nothing. */
      soon(from: number | undefined) {
        clearTimeout(this.hover);
        this.hover = setTimeout(() => {
          if (from === undefined && this.view.dom.querySelector(".cm-hint-card")?.contains(document.activeElement)) return;
          this.view.dispatch({ effects: openHint.of(from === undefined ? undefined : { from }) });
        }, from === undefined ? 300 : 120);
      }
      destroy() {
        this.rev++;
        clearTimeout(this.timer);
        clearTimeout(this.hover);
      }
    },
  );
  const inCard = (target: EventTarget | null) => target instanceof Element && target.closest(".cm-hint-card") !== null;
  const isOpen = (view: EditorView, from: number) => view.state.field(hintField).open?.pos === from;
  return [
    hintField,
    plugin,
    underlines,
    hintTheme,
    // On the whole editor, not its text alone: the control is a sibling of the text.
    ViewPlugin.define((view) => {
      /** What the pointer is on: a mark (its start), the card, or neither. Only a change of it starts a timer. */
      let on: number | "card" | undefined;
      const go = (next: typeof on) => {
        if (next === on) return;
        on = next;
        const p = view.plugin(plugin);
        if (next === "card" || (next !== undefined && isOpen(view, next))) clearTimeout(p?.hover);
        else p?.soon(next);
      };
      const move = (e: MouseEvent) => go(inCard(e.target) ? "card" : markAt(view, e)?.from);
      const leave = () => go(undefined);
      const click = (e: MouseEvent) => {
        if (inCard(e.target)) return;
        const mark = markAt(view, e);
        clearTimeout(view.plugin(plugin)?.hover);
        if (mark ? !isOpen(view, mark.from) : view.state.field(hintField).open) view.dispatch({ effects: openHint.of(mark && { from: mark.from }) });
      };
      view.dom.addEventListener("mousemove", move);
      view.dom.addEventListener("mouseleave", leave);
      view.dom.addEventListener("click", click);
      return {
        destroy() {
          view.dom.removeEventListener("mousemove", move);
          view.dom.removeEventListener("mouseleave", leave);
          view.dom.removeEventListener("click", click);
        },
      };
    }),
    Prec.high(keymap.of([
      {
        key: "Mod-.",
        run: (view) => {
          const { head } = view.state.selection.main;
          const near = marksOf(view.state.field(hintField).deco).sort((a, b) => Math.abs(a.to - head) - Math.abs(b.to - head))[0];
          if (near) view.dispatch({ effects: openHint.of({ from: near.from, focus: true }) });
          return near !== undefined;
        },
      },
      {
        key: "Escape",
        run: (view) => {
          if (!view.state.field(hintField).open) return false;
          view.dispatch({ effects: openHint.of(undefined) });
          return true;
        },
      },
    ])),
  ];
}
