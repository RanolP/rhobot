// The control under a marked word: one shape per kind of answer (a list, a calendar, a scale, a tone pad, swatches), each
// showing what a pick means before it is made, and a line to write an answer none of the options has. Plain DOM; it knows
// nothing of the editor.

import type { Hint, HintOption } from "../feedforward.ts";

export type CardActions = {
  /** The answer, as it is written into the message. */
  pick: (value: string) => void;
  /** The user does not want this word marked. */
  dismiss: () => void;
  close: () => void;
};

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

const DAY = 86_400_000;
const WEEKDAYS = ["월", "화", "수", "목", "금", "토", "일"];
const utc = (iso: string) => new Date(`${iso}T00:00:00Z`);
const isoOf = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (iso: string, n: number) => isoOf(new Date(utc(iso).getTime() + n * DAY));
/** Monday is 0. */
const weekday = (iso: string) => (utc(iso).getUTCDay() + 6) % 7;
const localToday = () => {
  const d = new Date();
  return isoOf(new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())));
};

/** A day or a range in words: "12월 26일(토)", "12월 28일(월)~1월 3일(일)"; the year only when it is another one and far off. */
export function rangeText(from: string, to: string, today: string): string {
  const day = (iso: string, prev?: string) => {
    const year = iso.slice(0, 4);
    const [m, d] = [Number(iso.slice(5, 7)), Number(iso.slice(8))];
    const showYear = year !== (prev ?? today).slice(0, 4) && Math.abs(utc(iso).getTime() - utc(today).getTime()) > 180 * DAY;
    const showMonth = prev === undefined || prev.slice(0, 7) !== iso.slice(0, 7);
    return `${showYear ? `${year}년 ` : ""}${showMonth ? `${m}월 ` : ""}${d}일(${WEEKDAYS[weekday(iso)]})`;
  };
  return from === to ? day(from) : `${day(from)}~${day(to, from)}`;
}

/** What a control tells the card: value() is the answer 넣기 writes, undefined while there is none. */
type Control = { body: HTMLElement; value: () => string | undefined };
type Kit = { hint: Hint; actions: CardActions; today: string; changed: () => void };

/** Arrow keys walk the buttons of a group. */
const arrows = (group: HTMLElement) =>
  group.addEventListener("keydown", (e) => {
    const step = e.key === "ArrowDown" || e.key === "ArrowRight" ? 1 : e.key === "ArrowUp" || e.key === "ArrowLeft" ? -1 : 0;
    if (step === 0) return;
    const all = [...group.querySelectorAll("button")];
    const at = all.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    e.preventDefault();
    all[(at + step + all.length) % all.length]?.focus();
  });

function list({ hint, actions, changed }: Kit): Control {
  const many = hint.ui === "many";
  const body = el("div", "hc-list");
  const picked = new Set<string>();
  hint.options.forEach((o, i) => {
    const row = button("", () => {
      if (!many) return actions.pick(o.label);
      if (!picked.delete(o.label)) picked.add(o.label);
      row.setAttribute("aria-pressed", String(picked.has(o.label)));
      changed();
    }, "hc-row");
    const icon = el("span", "hc-icon", o.emoji ?? "");
    if (o.color) icon.append(swatch(o.color));
    icon.setAttribute("aria-hidden", "true");
    const words = el("span", "hc-words");
    words.append(el("b", "", o.label), ...(o.note ? [el("small", "", o.note)] : []));
    if (hint.options.some((x) => x.emoji || x.color)) row.append(icon);
    row.append(words);
    if (i === hint.guess) row.append(el("span", "hc-guess", "짐작"));
    if (many) {
      row.setAttribute("aria-pressed", "false");
      const check = el("span", "hc-check");
      check.setAttribute("aria-hidden", "true");
      row.append(check);
    }
    body.append(row);
  });
  arrows(body);
  return { body, value: () => (picked.size === 0 ? undefined : hint.options.filter((o) => picked.has(o.label)).map((o) => o.label).join(", ")) };
}

const swatch = (colors: readonly string[]) => {
  const s = el("i", "hc-swatch");
  s.style.background = colors.length > 1 ? `linear-gradient(135deg, ${colors[0]} 50%, ${colors[1]} 50%)` : (colors[0] ?? "");
  return s;
};

function scale({ hint, changed }: Kit): Control {
  const body = el("div", "hc-scale");
  const input = el("input");
  const last = hint.options.length - 1;
  Object.assign(input, { type: "range", min: "0", max: String(last), value: String(hint.guess ?? Math.floor(last / 2)) });
  input.setAttribute("aria-label", hint.ask);
  const now = () => hint.options[Number(input.value)] as HintOption;
  const ticks = el("div", "hc-ticks");
  const marks = hint.options.map((o, i) => {
    const b = button("", () => {
      input.value = String(i);
      show();
      changed();
    });
    b.tabIndex = -1;
    b.title = o.label;
    b.append(el("i"), el("span", "", o.label));
    ticks.append(b);
    return b;
  });
  const note = el("p", "hc-note");
  const show = () => {
    marks.forEach((m, i) => m.classList.toggle("on", i === Number(input.value)));
    note.textContent = now().note ?? "";
    input.setAttribute("aria-valuetext", now().label);
  };
  input.addEventListener("input", () => {
    show();
    changed();
  });
  show();
  body.append(input, ticks);
  if (hint.options.some((o) => o.note)) body.append(note);
  return { body, value: () => now().label };
}

function dates({ hint, today, changed }: Kit): Control {
  const body = el("div", "hc-dates");
  const first = hint.guess === undefined ? undefined : hint.options[hint.guess];
  let sel = first?.from ? { from: first.from, to: first.to ?? first.from } : undefined;
  /** The first day of a range being picked: the next click ends it. */
  let anchor: string | undefined;
  let month = (sel?.from ?? hint.options[0]?.from ?? today).slice(0, 7);
  /** The one day Tab reaches; the arrow keys move it. */
  let at = sel?.from ?? hint.options[0]?.from ?? today;

  const chips = el("div", "hc-chips");
  const chipOf = hint.options.map((o) => {
    const [from, to] = [o.from ?? today, o.to ?? o.from ?? today];
    const b = button(o.label, () => {
      sel = { from, to };
      anchor = undefined;
      at = from;
      month = from.slice(0, 7);
      draw();
      changed();
    });
    b.title = rangeText(from, to, today);
    chips.append(b);
    return { b, from, to };
  });
  const title = el("b");
  const go = (n: number) => {
    const [y, m] = [Number(month.slice(0, 4)), Number(month.slice(5))];
    month = isoOf(new Date(Date.UTC(y, m - 1 + n, 1))).slice(0, 7);
    at = `${month}-01`;
    draw();
  };
  const prev = button("‹", () => go(-1), "hc-nav");
  const next = button("›", () => go(1), "hc-nav");
  prev.setAttribute("aria-label", "이전 달");
  next.setAttribute("aria-label", "다음 달");
  const head = el("div", "hc-month");
  head.append(prev, title, next);
  const grid = el("div", "hc-grid");
  const choose = (day: string) => {
    if (anchor !== undefined && day !== anchor) {
      sel = anchor < day ? { from: anchor, to: day } : { from: day, to: anchor };
      anchor = undefined;
    } else {
      sel = { from: day, to: day };
      anchor = day;
    }
    at = day;
    month = day.slice(0, 7);
    const held = grid.contains(document.activeElement);
    draw();
    if (held) focusDay();
    changed();
  };
  const focusDay = () => grid.querySelector<HTMLElement>("[tabindex='0']")?.focus();
  const draw = () => {
    title.textContent = `${month.slice(0, 4)}년 ${Number(month.slice(5))}월`;
    for (const c of chipOf) c.b.setAttribute("aria-pressed", String(sel?.from === c.from && sel.to === c.to));
    const start = addDays(`${month}-01`, -weekday(`${month}-01`));
    grid.replaceChildren(...WEEKDAYS.map((d) => el("span", "hc-wd", d)));
    // Always six weeks, so the card keeps its height from month to month.
    for (let i = 0; i < 42; i++) {
      const day = addDays(start, i);
      const b = button(String(Number(day.slice(8))), () => choose(day), "hc-day");
      const inside = sel !== undefined && day >= sel.from && day <= sel.to;
      b.classList.toggle("out", day.slice(0, 7) !== month);
      b.classList.toggle("today", day === today);
      b.classList.toggle("in", inside);
      b.classList.toggle("from", day === sel?.from);
      b.classList.toggle("to", day === sel?.to);
      b.tabIndex = day === at ? 0 : -1;
      b.setAttribute("aria-label", rangeText(day, day, today));
      b.setAttribute("aria-pressed", String(inside));
      grid.append(b);
    }
  };
  grid.addEventListener("keydown", (e) => {
    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[e.key];
    if (step === undefined) return;
    e.preventDefault();
    at = addDays(at, step);
    month = at.slice(0, 7);
    draw();
    focusDay();
  });
  draw();
  if (chipOf.length > 0) body.append(chips);
  body.append(head, grid);
  return { body, value: () => (sel ? rangeText(sel.from, sel.to, today) : undefined) };
}

function pad({ hint, changed }: Kit): Control {
  const body = el("div", "hc-padwrap");
  const axes = hint.axes ?? { x: ["", ""], y: ["", ""] };
  const area = el("div", "hc-pad");
  const sample = el("p", "hc-sample");
  let on = hint.guess ?? 0;
  const dots = hint.options.map((o, i) => {
    const b = button("", () => set(i), "hc-dot");
    // Kept off the rim, where the axis names are.
    b.style.left = `${50 + (o.x ?? 0) * 34}%`;
    b.style.top = `${50 - (o.y ?? 0) * 32}%`;
    b.title = o.label;
    b.setAttribute("aria-label", o.label);
    return b;
  });
  const set = (i: number) => {
    on = i;
    dots.forEach((d, j) => d.setAttribute("aria-pressed", String(j === i)));
    sample.textContent = hint.options[i]?.note ?? "";
    changed();
  };
  // Anywhere on the pad takes the nearest point.
  area.addEventListener("mousedown", (e) => e.preventDefault());
  area.addEventListener("click", (e) => {
    if (e.target instanceof Element && e.target.closest(".hc-dot")) return;
    const away = dots.map((d) => {
      const r = d.getBoundingClientRect();
      return Math.hypot(r.left + r.width / 2 - e.clientX, r.top + r.height / 2 - e.clientY);
    });
    set(away.indexOf(Math.min(...away)));
  });
  area.append(el("span", "hc-axis l", axes.x[0]), el("span", "hc-axis r", axes.x[1]), el("span", "hc-axis b", axes.y[0]), el("span", "hc-axis t", axes.y[1]), ...dots);
  arrows(area);
  body.append(area, sample);
  dots.forEach((d, j) => d.setAttribute("aria-pressed", String(j === on)));
  sample.textContent = hint.options[on]?.note ?? "";
  return { body, value: () => hint.options[on]?.label };
}

const CONTROLS: Record<Hint["ui"], (kit: Kit) => Control> = { choice: list, many: list, colors: list, scale, dates, pad };

export function hintCard(hint: Hint, actions: CardActions, today = localToday()): HTMLElement {
  const dom = el("div", "cm-hint-card");
  dom.setAttribute("role", "dialog");
  dom.setAttribute("aria-label", hint.ask);
  const leave = button("✕", actions.dismiss, "hc-x");
  leave.title = "표시 지우기";
  leave.setAttribute("aria-label", "표시 지우기");
  const now = el("output", "hc-now");
  const top = el("div", "hc-top");
  top.append(el("span", "hc-ask", hint.ask), leave);

  const own = el("input", "hc-own");
  own.type = "text";
  own.placeholder = "직접 쓰기";
  own.setAttribute("aria-label", `${hint.ask} 직접 쓰기`);
  const answer = () => {
    const typed = own.value.replace(/\s+/g, " ").trim();
    const chosen = control.value();
    // Several may apply: what is written joins the ticked ones. Elsewhere it replaces the pick.
    return typed === "" ? chosen : hint.ui === "many" && chosen ? `${chosen}, ${typed}` : typed;
  };
  const put = () => {
    const value = answer();
    if (value) actions.pick(value);
  };
  const done = button("넣기", put, "hc-done");
  const changed = () => {
    // Touched: the card no longer goes away when the pointer strays off it.
    dom.dataset["touched"] = "";
    refresh();
  };
  const refresh = () => {
    done.disabled = !answer();
    now.textContent = answer() ?? "";
  };
  const control = CONTROLS[hint.ui]({ hint, actions, today, changed });
  own.addEventListener("input", changed);
  const foot = el("div", "hc-foot");
  foot.append(own, done);
  // A list shows its picks itself; the others name the value in words.
  dom.append(top, ...(control.value() !== undefined || hint.ui === "dates" ? [now] : []), control.body, foot);
  control.body.classList.add("hc-body");
  refresh();
  dom.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      actions.close();
    } else if (e.key === "Enter" && e.target instanceof HTMLInputElement) {
      // The card sits inside the send form: Enter here answers the card, it must not send the message.
      e.preventDefault();
      put();
    }
  });
  return dom;
}

const CARD = ".cm-hint-card";
export const HINT_CARD_THEME = {
  ".cm-tooltip.cm-hint-card": { border: "1px solid var(--border-strong)", borderRadius: "12px", background: "var(--surface)", color: "var(--text)", boxShadow: "0 1px 2px rgba(0,0,0,.06), 0 8px 24px rgba(0,0,0,.14)" },
  [CARD]: { padding: "10px", width: "272px", maxWidth: "calc(100vw - 2rem)", fontFamily: "inherit", fontSize: "13px", lineHeight: "1.4", boxSizing: "border-box" },
  [`${CARD} button`]: { minWidth: "0", padding: "0", font: "inherit", border: "1px solid transparent", borderRadius: "8px", background: "transparent", color: "var(--text)", cursor: "pointer", filter: "none", whiteSpace: "normal" },
  [`${CARD} button:hover`]: { background: "var(--sunken)", filter: "none" },
  [`${CARD} button:focus-visible, ${CARD} input:focus-visible`]: { outline: "2px solid var(--accent)", outlineOffset: "0" },
  ".hc-top": { display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: "8px", color: "var(--muted)" },
  ".hc-ask": { overflowWrap: "anywhere" },
  [`${CARD} button.hc-x`]: { flex: "none", width: "20px", height: "20px", lineHeight: "1", color: "var(--muted)" },
  ".hc-now": { display: "block", minHeight: "1.4em", fontSize: "15px", fontWeight: "600", overflowWrap: "anywhere" },
  ".hc-body": { margin: "8px 0" },

  ".hc-list": { display: "flex", flexDirection: "column", gap: "2px" },
  [`${CARD} button.hc-row`]: { display: "flex", alignItems: "center", gap: "8px", width: "100%", padding: "6px 8px", textAlign: "left" },
  [`${CARD} button.hc-row[aria-pressed=true]`]: { background: "var(--accent-soft)" },
  ".hc-icon": { flex: "none", width: "22px", fontSize: "18px", lineHeight: "1", textAlign: "center" },
  ".hc-swatch": { display: "block", width: "22px", height: "22px", borderRadius: "50%", boxShadow: "inset 0 0 0 1px rgba(127,127,127,.4)" },
  ".hc-words": { flex: "1", minWidth: "0", overflowWrap: "anywhere" },
  ".hc-words b": { display: "block", fontWeight: "500" },
  ".hc-words small": { display: "block", fontSize: "12px", color: "var(--muted)" },
  ".hc-guess": { flex: "none", padding: "0 6px", borderRadius: "999px", background: "var(--sunken)", color: "var(--muted)", fontSize: "11px" },
  ".hc-check": { flex: "none", boxSizing: "border-box", width: "16px", height: "16px", border: "1.5px solid var(--border-strong)", borderRadius: "4px", fontSize: "11px", lineHeight: "13px", textAlign: "center" },
  "[aria-pressed=true] > .hc-check": { background: "var(--accent)", borderColor: "var(--accent)", color: "#fff" },
  "[aria-pressed=true] > .hc-check::before": { content: "'✓'" },

  [`${CARD} input[type=range]`]: { display: "block", width: "100%", margin: "0", padding: "0", border: "0", accentColor: "var(--accent)" },
  ".hc-ticks": { display: "flex", justifyContent: "space-between", gap: "2px", marginTop: "2px" },
  [`${CARD} .hc-ticks button`]: { flex: "0 1 auto", minWidth: "16px", fontSize: "11px", color: "var(--muted)", textAlign: "center" },
  [`${CARD} .hc-ticks button.on`]: { color: "var(--text)", fontWeight: "600" },
  ".hc-ticks i": { display: "block", width: "1px", height: "5px", margin: "0 auto 2px", background: "var(--border-strong)" },
  ".hc-ticks button:first-child": { textAlign: "left" },
  ".hc-note": { minHeight: "1.4em", margin: "6px 0 0", fontSize: "12px", color: "var(--muted)" },

  ".hc-chips": { display: "flex", flexWrap: "wrap", gap: "4px", marginBottom: "8px" },
  [`${CARD} .hc-chips button`]: { padding: "2px 9px", borderColor: "var(--border-strong)", borderRadius: "999px", fontSize: "12px" },
  [`${CARD} .hc-chips button[aria-pressed=true]`]: { background: "var(--accent-soft)", borderColor: "var(--accent)" },
  ".hc-month": { display: "flex", alignItems: "center", justifyContent: "space-between" },
  ".hc-month b": { fontWeight: "600" },
  [`${CARD} button.hc-nav`]: { width: "28px", height: "26px", fontSize: "17px", lineHeight: "1", color: "var(--muted)" },
  ".hc-grid": { display: "grid", gridTemplateColumns: "repeat(7, 1fr)", rowGap: "2px", marginTop: "4px", textAlign: "center" },
  ".hc-wd": { fontSize: "11px", color: "var(--muted)" },
  [`${CARD} button.hc-day`]: { height: "28px", fontVariantNumeric: "tabular-nums" },
  [`${CARD} button.hc-day.out`]: { color: "var(--muted)", opacity: ".55" },
  [`${CARD} button.hc-day.today`]: { fontWeight: "700", color: "var(--accent)" },
  [`${CARD} button.hc-day.in`]: { background: "var(--accent-soft)", borderRadius: "0", opacity: "1" },
  [`${CARD} button.hc-day.from, ${CARD} button.hc-day.to`]: { background: "var(--accent)", color: "#fff" },
  [`${CARD} button.hc-day.from`]: { borderRadius: "8px 0 0 8px" },
  [`${CARD} button.hc-day.to`]: { borderRadius: "0 8px 8px 0" },
  [`${CARD} button.hc-day.from.to`]: { borderRadius: "8px" },

  ".hc-pad": { position: "relative", height: "168px", border: "1px solid var(--border)", borderRadius: "8px", cursor: "pointer", background: "linear-gradient(var(--border),var(--border)) center/1px 72% no-repeat, linear-gradient(var(--border),var(--border)) center/64% 1px no-repeat, var(--sunken)" },
  ".hc-axis": { position: "absolute", maxWidth: "56px", fontSize: "11px", lineHeight: "1.2", color: "var(--muted)", pointerEvents: "none" },
  ".hc-axis.l": { left: "6px", top: "50%", transform: "translateY(-50%)" },
  ".hc-axis.r": { right: "6px", top: "50%", transform: "translateY(-50%)", textAlign: "right" },
  ".hc-axis.t, .hc-axis.b": { left: "0", right: "0", maxWidth: "none", textAlign: "center" },
  ".hc-axis.t": { top: "5px" },
  ".hc-axis.b": { bottom: "5px" },
  [`${CARD} button.hc-dot`]: { position: "absolute", width: "14px", height: "14px", transform: "translate(-50%,-50%)", border: "2px solid var(--surface)", borderRadius: "50%", background: "var(--muted)" },
  [`${CARD} button.hc-dot[aria-pressed=true]`]: { width: "22px", height: "22px", background: "var(--accent)" },
  ".hc-sample": { minHeight: "2.8em", margin: "8px 0 0", padding: "6px 8px", borderLeft: "2px solid var(--accent)", overflowWrap: "anywhere" },

  ".hc-foot": { display: "flex", gap: "6px", paddingTop: "8px", borderTop: "1px solid var(--border)" },
  [`${CARD} input.hc-own`]: { flex: "1", minWidth: "0", padding: "4px 8px", font: "inherit", border: "1px solid var(--border)", borderRadius: "8px" },
  [`${CARD} button.hc-done`]: { flex: "none", padding: "4px 12px", background: "var(--accent)", color: "#fff", fontWeight: "500" },
  [`${CARD} button.hc-done:disabled`]: { background: "var(--sunken)", color: "var(--muted)", opacity: "1", cursor: "default" },
};
