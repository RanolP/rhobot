import { createEffect, createSignal, For, onSettled, Show } from "solid-js";
import { type JSX, Portal } from "@solidjs/web";
import type { Rect, Spot } from "../desk.ts";
import type { Win } from "../window-list.ts";
import { begun, NEW_CHAT, ownImage, SHELF, type Slip, type SlipFrom, slipQuote, SLIP_STEPS, type SlipStep, SLIP_TEXT, stepBack } from "../slips.ts";
import { bookmarkTopic, getJson, live, navigate, onPage, post, setBookmarkTopic } from "./api.ts";

/** A slip's width on the canvas (page.ts .slip). */
const WIDE = 240;
/** This near the stage's left edge (px of the screen) a slip is let go onto the shelf. */
const EDGE = 40;
const PICTURE = /^image\/(?:png|jpeg|gif|webp)$/;
const PICTURE_MAX = 8 * 1024 * 1024;

type Piece = Pick<Slip, "text" | "link" | "image">;
export type Slips = {
  /** Those on this canvas, to be put in its world; and the shelf, on the stage over it. */
  world: () => JSX.Element;
  shelf: () => JSX.Element;
  /** Where the ones on the canvas are. */
  rects: () => Rect[];
  /** What a slip in the user's hand would do if let go now. */
  over: () => "shelf" | "form" | undefined;
  /** Begins a new one there. */
  write: (at: Spot) => void;
  paste: (e: ClipboardEvent, at: Spot) => void;
  dragOver: (e: DragEvent) => void;
  drop: (e: DragEvent) => void;
};

/** What is dropped or pasted, as a piece: one of the panel's own pictures, a link with its words, or words. */
function pieceOf(data: DataTransfer): Piece | undefined {
  const uri = data.getData("text/uri-list").split(/\r?\n/).find((l) => l !== "" && !l.startsWith("#"));
  const text = data.getData("text/plain").trim();
  const url = uri ?? (/^https?:\/\/\S+$/.test(text) ? text : undefined);
  if (url !== undefined && URL.canParse(url)) {
    const u = new URL(url);
    const own = u.pathname + u.search;
    if (u.origin === location.origin && ownImage(own)) return { text: "", image: own };
    if (/^https?:$/.test(u.protocol)) {
      const words = new DOMParser().parseFromString(data.getData("text/html"), "text/html").querySelector("a")?.textContent?.trim();
      return { text: words || (text === "" ? url : text), link: url };
    }
  }
  return text === "" ? undefined : { text };
}

/**
 * The user's slips (slips.ts) on the canvas. Written with a double click on the bare canvas, dropped or pasted there, or taken out of a
 * window by marking words in it. They are the user's: rhobot does not move them, and does not read one before it is asked about.
 * chat: the conversation whose canvas this is ("": a new one; undefined: none, no slips). spot: a place on the screen as one of the canvas.
 * show: brings a window in sight; false while it is not here.
 */
export function createSlips(on: { chat: () => string | undefined; stage: () => HTMLElement; spot: (e: { clientX: number; clientY: number }) => Spot; nameOf: (win: Win) => string; show: (win: Win) => boolean }): Slips {
  const [list, setList] = createSignal<readonly Slip[]>([]);
  const [editing, setEditing] = createSignal<string | undefined>(undefined);
  const [held, setHeld] = createSignal<string | undefined>(undefined);
  const [over, setOver] = createSignal<"shelf" | "form" | undefined>(undefined);
  const [top, setTop] = createSignal<string | undefined>(undefined);
  /** Words marked in a window, and where the way to take them out is shown. */
  const [marked, setMarked] = createSignal<{ text: string; from: SlipFrom; x: number; y: number } | undefined>(undefined);
  const nodes = new Map<string, HTMLElement>();
  // As last set (a signal reads back its old value until the next flush).
  let all: readonly Slip[] = [];
  let open: string | undefined;
  let busy = false;
  let pending = 0;
  let kick: (() => void) | undefined;
  /** What the user did to slips, the latest last; it stays as they go from one conversation to another. */
  let steps: readonly SlipStep[] = [];
  /** Where what is being dragged by the browser (words, a picture, a link) comes from. */
  let source: SlipFrom | undefined;

  const here = () => { const c = on.chat(); return c === "" ? NEW_CHAT : c; };
  const set = (next: readonly Slip[]) => {
    all = next;
    setList(next);
  };
  const has = (s: Slip) => (all.some((x) => x.id === s.id) ? all.map((x) => (x.id === s.id ? s : x)) : [...all, s]);
  const load = async () => {
    const chat = here();
    if (chat === undefined) return set([]);
    const got = await getJson<{ slips: Slip[] }>(`/api/slips?thread=${encodeURIComponent(chat)}`);
    // What is being written, moved or saved here is newer than what was read; the save tells of itself.
    if (got && chat === here() && pending === 0 && !busy && open === undefined) set(got.slips);
  };
  const send = async (body: { put: Slip } | { drop: string }, undo: () => void) => {
    pending++;
    try {
      const res = await post("/api/slips", body);
      if (!res.ok) throw new Error(await res.text());
      const { slip } = (await res.json()) as { slip?: Slip };
      // A picture handed over has an address of its own now.
      if (slip?.image !== undefined) set(all.map((s) => (s.id === slip.id ? { ...s, image: slip.image } : s)));
    } catch (e) {
      undo();
      toast(`쪽지를 저장하지 못했어: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      pending--;
    }
  };
  /** Has the slip on screen as it is now: none, or one of another conversation, is not here. */
  const showAs = (id: string, s: Slip | undefined) => set(s !== undefined && (s.thread === here() || s.thread === SHELF) ? has(s) : all.filter((x) => x.id !== id));
  /** Changes a slip from was to is, on screen at once; a save that fails takes it back. */
  const change = (step: SlipStep, failed: () => void) => {
    const { was, is } = step;
    const id = (is ?? was)?.id;
    if (id === undefined) return;
    showAs(id, is);
    void send(is === undefined ? { drop: id } : { put: is }, () => {
      showAs(id, was);
      failed();
    });
  };
  const does = (step: SlipStep) => {
    steps = [...steps, step].slice(-SLIP_STEPS);
    change(step, () => { steps = steps.filter((x) => x !== step); });
  };
  const save = (is: Slip, was?: Slip) => does(was === undefined ? { is } : { was, is });
  const remove = (was: Slip) => {
    does({ was });
    // The focus would go with it, and the canvas no longer hear the key that brings it back.
    on.stage().querySelector<HTMLElement>(".wk-desk")?.focus({ preventScroll: true });
  };
  /** Takes back the last thing done to a slip here; false when there is none. */
  const undo = (): boolean => {
    const chat = here();
    const last = chat === undefined ? undefined : stepBack(steps, chat);
    if (last === undefined) return false;
    const { was, is } = last.step;
    const before = steps;
    steps = last.rest;
    if (was !== undefined) setTop(was.id);
    change({ ...(is === undefined ? {} : { was: is }), ...(was === undefined ? {} : { is: was }) }, () => { steps = before; });
    return true;
  };
  const make = (piece: Piece, thread: string, at: Spot, from?: SlipFrom): Slip => ({ id: crypto.randomUUID(), thread, x: Math.round(at.x), y: Math.round(at.y), at: new Date().toISOString(), ...piece, text: piece.text.slice(0, SLIP_TEXT), ...(from === undefined ? {} : { from }) });
  const edit = (id: string | undefined) => {
    open = id;
    setEditing(id);
  };
  const write = (at: Spot) => {
    const chat = here();
    if (chat === undefined) return;
    const s = make({ text: "" }, chat, at);
    set(has(s));
    setTop(s.id);
    edit(s.id);
  };
  /** An empty one is no slip. */
  const written = (id: string, text: string) => {
    if (open !== id) return;
    edit(undefined);
    const s = all.find((x) => x.id === id);
    if (s === undefined) return;
    if (text.trim() !== "" && text !== s.text) save({ ...s, text }, s.text === "" ? undefined : s);
    else if (text.trim() === "" && s.text !== "") remove(s);
    else if (text.trim() === "") set(all.filter((x) => x.id !== id));
    kick?.();
  };
  const addPicture = (f: File, thread: string, at: Spot) => {
    if (!PICTURE.test(f.type) || f.size > PICTURE_MAX) return toast("쪽지에는 8MB 아래 그림만 붙일 수 있어");
    const r = new FileReader();
    r.onload = () => save(make({ text: "", image: String(r.result) }, thread, at));
    r.readAsDataURL(f);
  };
  /** Puts it into the next message, with the ones put there before it: the user writes what they want of them. */
  const ask = async (s: Slip) => {
    if (s.image !== undefined) {
      const blob = await fetch(s.image).then((r) => (r.ok ? r.blob() : undefined), () => undefined);
      if (blob === undefined) return toast("그림을 읽지 못했어");
      dispatchEvent(new CustomEvent("rhobot:attach", { detail: new File([blob], "쪽지", { type: blob.type }) }));
    }
    if (s.text !== "" || s.link !== undefined) {
      const before = bookmarkTopic();
      const quote = slipQuote(s);
      const quotes = before?.kind === "slip" ? [...(before.quote ?? "").split("\n\n").filter((q) => q !== quote), quote] : [quote];
      setBookmarkTopic({ kind: "slip", id: "", url: "", text: s.text, quote: quotes.join("\n\n") });
    }
    on.stage().parentElement?.querySelector<HTMLElement>(".wk-foot .cm-content")?.focus();
  };
  /** Back to what it was taken from: the window, in the conversation it was in then, and in the chat the message. */
  const goBack = (f: SlipFrom) => {
    if (f.thread !== here() && f.thread !== NEW_CHAT) navigate(`/threads/${encodeURIComponent(f.thread)}`);
    let tries = 25;
    const look = () => {
      if (tries-- <= 0) return;
      if ((f.thread !== here() && f.thread !== NEW_CHAT) || !on.show(f.win)) return void setTimeout(look, 200);
      if (f.ev !== undefined) find();
    };
    const find = () => {
      const log = document.querySelector<HTMLElement>("#log");
      const msg = log?.querySelector<HTMLElement>(`[data-ev="${CSS.escape(f.ev ?? "")}"]`);
      if (!log || !msg) return void (tries-- > 0 && setTimeout(find, 200));
      const [box, r] = [log.getBoundingClientRect(), msg.getBoundingClientRect()];
      // Both as drawn, on a canvas that may be zoomed.
      log.scrollTop += ((r.top - box.top) * log.offsetHeight) / box.height - 24;
      msg.animate([{ outline: "3px solid var(--accent)", outlineOffset: "4px" }, { outline: "3px solid transparent", outlineOffset: "4px" }], 1800);
    };
    look();
  };

  /** The window something on the page is in, as where a piece comes from. */
  const fromOf = (n: Node | null): SlipFrom | undefined => {
    const el = n instanceof Element ? n : n?.parentElement;
    const win = el?.closest<HTMLElement>("[data-win]")?.dataset["win"] as Win | undefined;
    const thread = here();
    if (win === undefined || thread === undefined) return undefined;
    const ev = el?.closest<HTMLElement>("[data-ev]")?.dataset["ev"];
    return { win, thread, name: on.nameOf(win), ...(ev === undefined ? {} : { ev }) };
  };

  const down = (e: PointerEvent, s: Slip) => {
    if (e.button !== 0 || open === s.id || (e.target as Element).closest("button,a")) return;
    e.preventDefault();
    const el = e.currentTarget as HTMLElement;
    el.focus({ preventScroll: true });
    setTop(s.id);
    const r = el.getBoundingClientRect();
    // Where on the slip the hand is, in the slip's own size: on the shelf it is drawn smaller.
    const grab = { x: ((e.clientX - r.left) / r.width) * WIDE, y: ((e.clientY - r.top) / r.width) * WIDE };
    const start = { x: e.clientX, y: e.clientY };
    let moved = false;
    let now = s;
    const move = (m: PointerEvent) => {
      if (m.pointerId !== e.pointerId) return;
      if (!moved && Math.hypot(m.clientX - start.x, m.clientY - start.y) < 4) return;
      const chat = here();
      if (chat === undefined) return;
      moved = busy = true;
      setHeld(s.id);
      const p = on.spot(m);
      now = { ...s, thread: chat, x: Math.round(p.x - grab.x), y: Math.round(p.y - grab.y) };
      set(has(now));
      setOver(m.clientX - on.stage().getBoundingClientRect().left < EDGE ? "shelf" : document.elementsFromPoint(m.clientX, m.clientY).some((x) => x.closest(".wk-foot>form")) ? "form" : undefined);
    };
    const end = (u: PointerEvent) => {
      if (u.pointerId !== e.pointerId) return;
      removeEventListener("pointermove", move);
      removeEventListener("pointerup", end);
      removeEventListener("pointercancel", end);
      busy = false;
      setHeld(undefined);
      const to = moved && u.type === "pointerup" ? over() : undefined;
      setOver(undefined);
      if (u.type === "pointercancel") return set(has(s));
      if (!moved) return s.image === undefined ? edit(s.id) : undefined;
      // Let go over the form it is asked about, and is back where it was.
      if (to === "form") {
        set(has(s));
        void ask(s);
      } else save(to === "shelf" ? { ...now, thread: SHELF, x: 0, y: 0 } : now, s);
    };
    addEventListener("pointermove", move);
    addEventListener("pointerup", end);
    addEventListener("pointercancel", end);
  };
  const key = (e: KeyboardEvent, s: Slip) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === "Delete" || e.key === "Backspace") remove(s);
    else if (e.key === "Enter" && s.image === undefined) edit(s.id);
    else return;
    e.preventDefault();
  };

  onSettled(() => {
    const stop = live(load, (run) => ((kick = run), onPage("slips", run)));
    const floor = on.stage().parentElement as HTMLElement;
    const began = (e: DragEvent) => { source = fromOf(e.target as Node); };
    const ended = () => { source = undefined; };
    const look = () => setTimeout(() => {
      const sel = getSelection();
      const text = sel?.toString().trim() ?? "";
      if (sel === null || sel.rangeCount === 0 || text === "") return setMarked(undefined);
      const range = sel.getRangeAt(0);
      const from = floor.contains(range.commonAncestorContainer) ? fromOf(range.commonAncestorContainer) : undefined;
      if (from === undefined) return setMarked(undefined);
      const r = range.getBoundingClientRect();
      setMarked({ text, from, x: Math.max(8, Math.min(r.left, innerWidth - 120)), y: Math.max(8, r.top - 36) });
    }, 0);
    const away = (e: Event) => { if (!(e.target as Element | null)?.closest?.(".slip-out")) setMarked(undefined); };
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMarked(undefined);
      // Only on the canvas and its slips: what is written in, and the windows, have an undo of their own.
      const t = e.target as Element;
      if (e.key.toLowerCase() !== "z" || !(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || busy || t.matches("textarea") || !(t.matches(".wk-desk") || t.closest(".slip"))) return;
      if (undo()) e.preventDefault();
    };
    floor.addEventListener("dragstart", began);
    document.addEventListener("dragend", ended);
    floor.addEventListener("mouseup", look);
    document.addEventListener("mousedown", away);
    floor.addEventListener("wheel", away, { passive: true });
    document.addEventListener("keydown", esc);
    return () => {
      stop();
      floor.removeEventListener("dragstart", began);
      document.removeEventListener("dragend", ended);
      floor.removeEventListener("mouseup", look);
      document.removeEventListener("mousedown", away);
      floor.removeEventListener("wheel", away);
      document.removeEventListener("keydown", esc);
    };
  });
  createEffect(on.chat, () => {
    edit(undefined);
    if (here() !== NEW_CHAT) steps = begun(steps);
    set(all.filter((s) => s.thread === SHELF));
    kick?.();
  });

  /** Dropping back into the window it was dragged from is a slip of the hand; a field takes the words itself. */
  const takes = (e: DragEvent) => {
    const t = e.target as Element;
    if (here() === undefined || t.closest("input,textarea,[contenteditable=true]")) return false;
    return source === undefined || t.closest<HTMLElement>("[data-win]")?.dataset["win"] !== source.win;
  };
  const edgeOr = (e: DragEvent) => (e.clientX - on.stage().getBoundingClientRect().left < EDGE ? SHELF : here());

  const card = (s: () => Slip, where?: () => JSX.CSSProperties) => (
    <div
      ref={(el: HTMLElement) => { nodes.set(s().id, el); }}
      class={{ slip: true, piece: s().from !== undefined, held: held() === s().id }}
      style={where?.() ?? {}}
      tabindex="0"
      role="group"
      aria-label={`쪽지: ${s().text.slice(0, 60) || "그림"}`}
      onPointerDown={(e) => down(e, s())}
      onKeyDown={(e) => key(e, s())}
    >
      <Show when={s().image}>{(src) => <img src={src()} alt="" draggable="false" />}</Show>
      <Show when={editing() === s().id} fallback={<Show when={s().text}>{(t) => <p>{t()}</p>}</Show>}>
        <Writing value={s().text} done={(text) => written(s().id, text)} />
      </Show>
      <Show when={editing() !== s().id}>
        <div class="slip-acts">
          <Show when={s().from}>{(f) => <button type="button" title="떼어 온 자리로 가기" onClick={() => goBack(f())}>{f().name} ↗</button>}</Show>
          <Show when={s().link}>{(l) => <a href={l()} target="_blank" rel="noreferrer">{new URL(l()).hostname} ↗</a>}</Show>
          <button type="button" class="ask" title="다음 메시지에 붙이기" onClick={() => void ask(s())}>묻기</button>
          <button type="button" title="쪽지 버리기" aria-label="쪽지 버리기" onClick={() => remove(s())}>×</button>
        </div>
      </Show>
    </div>
  );

  return {
    over,
    write,
    rects: () => list().filter((s) => s.thread === here()).map((s) => ({ x: s.x, y: s.y, w: WIDE, h: nodes.get(s.id)?.offsetHeight ?? 80 })),
    paste: (e, at) => {
      const chat = here();
      if (chat === undefined || e.clipboardData === null) return;
      const file = e.clipboardData.files[0];
      const piece = pieceOf(e.clipboardData);
      if (piece !== undefined) save(make(piece, chat, at));
      else if (file !== undefined) addPicture(file, chat, at);
      else return;
      e.preventDefault();
    },
    dragOver: (e) => {
      if (!takes(e) || !(e.dataTransfer?.types ?? []).some((t) => t === "text/plain" || t === "text/uri-list" || t === "Files")) return;
      e.preventDefault();
      setOver(edgeOr(e) === SHELF ? "shelf" : undefined);
    },
    drop: (e) => {
      const to = edgeOr(e);
      const from = source;
      const mine = takes(e);
      setOver(undefined);
      if (!mine || to === undefined || e.dataTransfer === null) return;
      e.preventDefault();
      const p = on.spot(e);
      const at = to === SHELF ? { x: 0, y: 0 } : { x: p.x - 16, y: p.y - 12 };
      const piece = pieceOf(e.dataTransfer);
      if (piece !== undefined) save(make(piece, to, at, from));
      else for (const f of e.dataTransfer.files) addPicture(f, to, at);
    },
    world: () => (
      <For each={list().filter((s) => s.thread !== SHELF)} keyed={(s: Slip) => s.id}>
        {(s) => card(s, () => ({ transform: `translate(${s().x}px,${s().y}px)`, "z-index": String(top() === s().id ? 82 : 81) }))}
      </For>
    ),
    shelf: () => (
      <>
        <div class={{ "slip-shelf": true, over: over() === "shelf" }} role="group" aria-label="선반: 어느 대화에서나 보이는 쪽지">
          <For each={list().filter((s) => s.thread === SHELF)} keyed={(s: Slip) => s.id}>{(s) => card(s)}</For>
        </div>
        <Show when={marked()}>
          {(m) => (
            <Portal>
              <button type="button" class="slip-out" title="왼쪽 선반에 쪽지로 올려 두기" style={{ left: `${m().x}px`, top: `${m().y}px` }} onMouseDown={(e) => e.preventDefault()} onClick={() => {
                save(make({ text: m().text }, SHELF, { x: 0, y: 0 }, m().from));
                setMarked(undefined);
                getSelection()?.removeAllRanges();
                document.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
              }}>떼어 두기</button>
            </Portal>
          )}
        </Show>
      </>
    ),
  };
}

function Writing(props: { value: string; done: (text: string) => void }) {
  let box!: HTMLTextAreaElement;
  const fit = () => {
    box.style.height = "0";
    box.style.height = `${box.scrollHeight}px`;
  };
  onSettled(() => {
    fit();
    box.focus({ preventScroll: true });
    box.setSelectionRange(box.value.length, box.value.length);
  });
  return (
    <textarea
      ref={box}
      rows={1}
      maxlength={SLIP_TEXT}
      aria-label="쪽지"
      placeholder="쪽지"
      value={props.value}
      onInput={fit}
      onBlur={(e) => props.done(e.currentTarget.value)}
      onKeyDown={(e) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key !== "Escape" && !(e.key === "Enter" && (e.metaKey || e.ctrlKey))) return;
        // Leaves the field, which is then done, and stays on the slip.
        e.currentTarget.closest<HTMLElement>(".slip")?.focus({ preventScroll: true });
      }}
    />
  );
}
