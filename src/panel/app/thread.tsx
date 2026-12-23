import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { bookmarkLines, bookmarkTopic, debug, getJson, live, navigate, on, onPage, post, refresh, route, setBookmarkTopic, setTodoTopic, todoTopic } from "./api.ts";
import type { Hint } from "../feedforward.ts";
import type { HeadPart, Item, ItemOf, Log } from "../log-types.ts";
import { type Composer,createComposer } from "./composer.ts";
import { Head, reuse, Rows, Working } from "./messages.tsx";
import { type Follow, followEnd } from "./scroll.ts";
import { anyBusy } from "./sidebar.tsx";
import { Sketch } from "./sketch.tsx";
import { WorkToggle } from "./work.tsx";
import { groupAsks, type Layer } from "../deploy.ts";
import { Stack } from "./stack.tsx";

export type Req = { id: string; threadId?: string; threadTitle?: string; kind: "input" | "decision"; question: string; options?: string[]; layers?: Layer[] };
type Limit = { type: string; percent: number; resetsAt?: string; status?: string; at?: string };
/** agents: set on an ended thread, the agents it may reopen on (its own resumes the session, another continues from a compacted handoff). */
type ComposerInfo = { agent?: string; model?: string; limits: Limit[]; agents?: { id: string; model: string }[] };
type View = Log & { id: string; stamp?: string; title: string; open: boolean; header: HeadPart[]; requests: Req[]; kind?: "dispatch"; composer?: ComposerInfo; read?: { at: string; back: number } };

const LIMIT_LABELS: Record<string, string> = { five_hour: "5h", seven_day: "7d", seven_day_opus: "7d opus", seven_day_sonnet: "7d sonnet" };
const limitOrder = (type: string) => { const i = Object.keys(LIMIT_LABELS).indexOf(type); return i < 0 ? 99 : i; };
const when = (iso: string) => new Date(iso).toLocaleString("ko-KR", { month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false });

/** The models.dev provider id of a model id, for its logo (AI Elements' ModelSelectorLogo uses models.dev/logos/<provider>.svg). */
const providerOf = (model: string) => (/^claude|^(opus|sonnet|haiku)$/.test(model) ? "anthropic" : /^(gpt|o\d|codex)/.test(model) ? "openai" : /^gemini/.test(model) ? "google" : undefined);
/** A model id written out: claude-opus-5-5 → Claude Opus 5.5, gpt-6.2-sol → GPT-6.2 Sol. */
function modelName(model: string): string {
  const claude = /^claude-([a-z]+)-(\d+)(?:-(\d))?(?:-\d{8})?$/.exec(model);
  if (claude) return `Claude ${cap(claude[1] as string)} ${claude[2]}${claude[3] === undefined ? "" : `.${claude[3]}`}`;
  const gpt = /^gpt-([\d.]+)(?:-(.+))?$/.exec(model);
  if (gpt) return `GPT-${gpt[1]}${gpt[2] === undefined ? "" : ` ${gpt[2].split("-").map(cap).join(" ")}`}`;
  return model.split("-").map(cap).join(" ");
}
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** AI Elements' Context icon: a ring filled to the used share of a window. */
function Ring(props: { percent: number }) {
  const r = 10;
  const c = 2 * Math.PI * r;
  return (
    <svg class="ring" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
      <circle cx="12" cy="12" r={r} fill="none" stroke="currentColor" stroke-width="3" opacity="0.25" />
      <circle cx="12" cy="12" r={r} fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-dasharray={`${c} ${c}`} stroke-dashoffset={c * (1 - Math.min(100, Math.max(0, props.percent)) / 100)} transform="rotate(-90 12 12)" />
    </svg>
  );
}

/** Under the composer: the provider's logo, the full name of the model the next turn runs on, and a ring per rate-limit window (reset time on hover). */
function ComposerFoot(props: { info?: ComposerInfo; pick?: string; onPick?: (agent: string) => void }) {
  const limits = () => [...(props.info?.limits ?? [])].sort((a, b) => limitOrder(a.type) - limitOrder(b.type));
  const choices = () => props.info?.agents;
  const picked = () => props.pick ?? props.info?.agent ?? "";
  return (
    <Show when={props.info?.model !== undefined || limits().length > 0 || choices() !== undefined}>
      <div class="composer-foot">
        <Show when={choices()}>
          {(list) => (
            <select
              class="model"
              title={picked() === props.info?.agent ? "같은 모델: 끝난 세션 그대로 다시 열기" : "다른 모델: 지금까지를 압축해 새 세션으로 이어 가기"}
              value={picked()}
              onChange={(e) => props.onPick?.(e.currentTarget.value)}
            >
              <For each={list()} keyed={(a: { id: string; model: string }) => a.id}>
                {(a) => <option value={a().id}>{`${modelName(a().model)} · ${a().id}${a().id === props.info?.agent ? " (이어서)" : " (압축 후 전환)"}`}</option>}
              </For>
            </select>
          )}
        </Show>
        <Show when={choices() === undefined && props.info?.model}>
          {(m) => (
            <span class="model" title={[m(), props.info?.agent ? `agent ${props.info.agent}` : ""].filter((s) => s !== "").join(" · ")}>
              <Show when={providerOf(m())}>{(p) => <img class="provider" src={`https://models.dev/logos/${p()}.svg`} alt={p()} width="14" height="14" />}</Show>
              {modelName(m())}
            </span>
          )}
        </Show>
        <For each={limits()} keyed={(l: Limit) => l.type}>
          {(l) => (
            <span
              class={`limit${l().percent >= 90 ? " danger" : l().percent >= 75 ? " warn" : ""}`}
              title={[`${LIMIT_LABELS[l().type] ?? l().type} ${Math.round(l().percent)}%`, l().resetsAt ? `리셋 ${when(l().resetsAt as string)}` : "", l().at ? `읽은 때 ${when(l().at as string)}` : "", l().status && l().status !== "allowed" ? l().status : ""].filter((s) => s !== "").join(" · ")}
            >
              <Ring percent={l().percent} />
              {LIMIT_LABELS[l().type] ?? l().type} <b>{Math.round(l().percent)}%</b>
            </span>
          )}
        </For>
      </div>
    </Show>
  );
}

// Kept outside the views, so a thread's unsent text, pasted images and sending bubbles wait for it while another is shown.
const drafts = new Map<string, string>();
/** An attached file waiting to send: an image shows as a picture, any other file as its name. */
/** An attachment: a pasted image keeps its data: URL (it is shown in the bubble); any other file keeps the File, uploaded on send. */
type Att = { name: string; url: string; file?: File };
const isPic = (a: Att) => /^data:image\/(png|jpeg|gif|webp);/.test(a.url);
const trays = new Map<string, Att[]>();
/** Optimistic sends: a bubble shows at once and stays until the journal shows the message (counted by text against how many it had when sent); a failed one keeps its text. */
type Out = { key: number; text: string; atts: Att[]; thread: string; seen: number; state: "sending" | "sent" | "failed"; note: string };
let outbox: readonly Out[] = [];
const [sends, setSends] = createSignal<readonly Out[]>(outbox);
/** The one way the outbox changes: the list and what is drawn from it move together. */
const setOutbox = (next: readonly Out[]) => {
  outbox = next;
  setSends(next);
};
let outKey = 0;
let sendChain = Promise.resolve();
/** The last view each thread showed: a thread seen before paints from it at once, then its fresh view arrives. */
const views = new Map<string, View>();
/** How many of a thread's latest log entries the view asks for; "이전 대화 더 보기" grows it a page at a time. */
const PAGE = 150;
/** An Amp thread's items per page (the server's AMP_PAGE): its tool cards weigh far more than a rhobot entry. */
const AMP_STEP = 30;
const tails = new Map<string, number>();

/** An outside agent's conversation shown in this view: an Amp thread or a Claude Code cloud session, read and sent to through the server's /api/page/<kind>/<id> and /api/<kind>/send. */
type Ext = { kind: "amp" | "cc"; id: string };

/** An outside thread's page as a thread view: no requests (the other agent keeps those itself); the composer foot names the thread's model when known. */
async function extView(ext: Ext, n: number): Promise<View | undefined> {
  const p = await getJson<Log & { title: string; header: HeadPart[]; composer?: ComposerInfo }>(`/api/page/${ext.kind}/${encodeURIComponent(ext.id)}?n=${n}`);
  return p ? { ...p, id: `${ext.kind}:${ext.id}`, open: true, requests: [] } : undefined;
}

/** A message on its way: drawn like the sent one it turns into. */
function Pending(props: { out: Out }) {
  return (
    <div class={`msg in pending ${props.out.state}`}>
      <Show when={props.out.text}>{(t) => <div class="text">{t()}</div>}</Show>
      <For each={props.out.atts}>{(a) => (isPic(a) ? <img class="shot" src={a.url} alt={a.name} /> : <span class="file-chip">📎 {a.name}</span>)}</For>
      <div class="meta">{props.out.note}</div>
    </div>
  );
}

/** One chat: a thread's log, its open requests and the composer; without id, a new chat whose first send opens the thread. */
export function ThreadView(props: { id?: string; amp?: string; cc?: string }) {
  // An Amp thread (amp: its T-… id) or a Claude cloud session (cc: its rt_… remote task id) shows in this same view: its log is
  // read from and its messages sent through that agent.
  const amp: Ext | undefined = props.amp ? { kind: "amp", id: props.amp } : props.cc ? { kind: "cc", id: props.cc } : undefined;
  const id = () => (amp ? `${amp.kind}:${amp.id}` : props.id ?? "");
  const step = amp ? AMP_STEP : PAGE;
  // A thread seen before is drawn at once from its last view; one not seen yet waits on a skeleton that shows only if it takes long.
  const [view, setView] = createSignal<View | undefined>(views.get(id()));
  const title = () => view()?.title ?? (id() ? "" : "New chat");
  const reqs = () => view()?.requests ?? [];
  // A dispatch (파견) page is read only: the fork takes no messages, its parent thread does.
  const readOnly = () => view()?.kind === "dispatch";
  const [images, setImages] = createSignal<Att[]>([]);
  const [fresh, setFresh] = createSignal<ComposerInfo | undefined>(undefined);
  const info = () => (id() ? view()?.composer : fresh());
  // The agent an ended thread reopens on, when the user picked one other than its own.
  const [pick, setPick] = createSignal<string | undefined>(undefined);
  const mySends = createMemo(() => sends().filter((o) => o.thread === id()));
  const [away, setAway] = createSignal(false);
  let logEl!: HTMLDivElement;
  let rowsEl!: HTMLDivElement;
  let follow: Follow | undefined;
  let box!: HTMLDivElement;
  let composer: Composer | undefined;
  // The items on screen, as last set (a signal reads back its old value until the next flush).
  let items: Item[] = views.get(id())?.log ?? [];
  let gone = false;
  // A view read in flight, the stamp the stream pushed meanwhile, and the stream's run (to read again when they differ).
  let loading = false;
  let pending: string | undefined;
  let kick: (() => void) | undefined;
  let composerRead = false;

  const sentCount = (text: string) => items.filter((x) => x.kind === "msg" && x.side === "in" && (x.text ?? "") === text).length;
  const settleOutbox = () => {
    const left = outbox.filter((o) => !(o.thread === id() && o.state === "sent" && sentCount(o.text) > o.seen));
    if (left.length !== outbox.length) setOutbox(left);
  };
  const show = (v: View) => {
    items = v.log = reuse(items, v.log);
    views.set(id(), v);
    setView(v);
    document.title = `${v.title} · rhobot`;
    settleOutbox();
  };
  // Reading position (threads the server keeps a mark for): the time read up to, the message the "새 메시지" line sits above,
  // and whether the user put messages back to unread (then this visit no longer marks anything read by itself).
  let readAt: string | undefined;
  let line: string | undefined;
  const [newFrom, setNewFrom] = createSignal<string | undefined>(undefined);
  const drawLine = (at: string | undefined) => setNewFrom((line = at));
  let hold = false;
  // Whether this visit has read the thread from the server yet (until then it shows the last view it had).
  let first = true;
  // Since when the user has been looking: a message from before that arrived while they were away.
  let backAt = Date.now();
  const atEnd = () => logEl.scrollTop + logEl.clientHeight >= logEl.scrollHeight - 40;
  const looking = () => !document.hidden && document.hasFocus();
  const said = () => items.filter((x): x is ItemOf<"msg"> & { at: string } => x.kind === "msg" && x.said === true && x.at !== undefined);
  /** Marks everything shown as read once the user is looking at the end of the log. */
  const seen = () => {
    if (gone || hold || first || readAt === undefined || !looking() || !atEnd()) return;
    const last = said().reduce((m, x) => (x.at > m ? x.at : m), readAt);
    if (last === readAt) return;
    const was = readAt;
    readAt = last;
    // A mark that was not saved (the server restarting) is sent again on the next look, scroll or view.
    void post("/api/threads/read", { id: id(), upTo: last }).then((r) => r.ok, () => false).then((ok) => {
      if (!ok && readAt === last) readAt = was;
    });
  };
  const markUnread = async (item: ItemOf<"msg">) => {
    if (item.at === undefined) return;
    const was = { readAt, line, hold };
    readAt = new Date(Date.parse(item.at) - 1).toISOString();
    hold = true;
    drawLine(item.id);
    const why = await post("/api/threads/read", { id: id(), from: item.at }).then(async (r) => (r.ok ? undefined : await r.text()), (e: unknown) => String(e));
    if (why === undefined || gone) return;
    ({ readAt, hold } = was);
    drawLine(was.line);
    toast(why);
  };
  /** A view just read from the server: shows it, with the line above the first message that came while the user was not looking. */
  const arrive = (v: View) => {
    const watched = !first && atEnd() && looking();
    first = false;
    show(v);
    if (hold || v.read === undefined) return;
    // A read sent a moment ago may not be in this view yet: the mark only moves forward here.
    if (readAt === undefined || v.read.at > readAt) readAt = v.read.at;
    const unread = said().find((x) => x.at > (readAt as string));
    if (unread && unread.id !== line && !(watched && Date.parse(unread.at) >= backAt)) {
      follow?.fromLine();
      drawLine(unread.id);
    }
    // Once the rows are drawn and the log has scrolled to its place.
    requestAnimationFrame(() => setTimeout(seen, 0));
  };
  // The earlier part of a long thread: a page more, with the place being read kept where it was.
  const [older, setOlder] = createSignal(false);
  const loadOlder = async () => {
    setOlder(true);
    tails.set(id(), (tails.get(id()) ?? step) + step);
    await load(() => follow?.hold());
    setOlder(false);
  };
  const load = async (before?: () => void): Promise<void> => {
    if (!id()) {
      // A new chat has no view: its footer shows the default agent's model, read once per visit (it does not move while you type).
      if (composerRead) return;
      const c = await getJson<ComposerInfo>("/api/composer");
      if (c && !gone) {
        composerRead = true;
        setFresh(c);
      }
      return;
    }
    loading = true;
    pending = undefined;
    const v = await (amp ? extView(amp, tails.get(id()) ?? step) : getJson<View>(`/api/threads/${encodeURIComponent(id())}/view?tail=${tails.get(id()) ?? PAGE}`)).finally(() => (loading = false));
    const moved = pending !== undefined && pending !== v?.stamp;
    pending = undefined;
    if (moved) kick?.();
    if (!v || gone) return;
    // The first unread message may sit further back than one page (a news channel's log is mostly events): read that far.
    if (first && v.read && v.read.back > (tails.get(id()) ?? PAGE)) {
      tails.set(id(), v.read.back + 10);
      return load(before);
    }
    before?.();
    arrive(v);
  };

  onSettled(() => {
    if (id() && !amp) document.body.dataset.thread = id();
    else delete document.body.dataset.thread;
    const known = views.get(id())?.title ?? (id() ? undefined : "New chat");
    if (known !== undefined) document.title = `${known} · rhobot`;
    follow = followEnd(logEl, rowsEl, setAway);
    const draftOf = id();
    composer = createComposer(box, {
      value: drafts.get(draftOf) ?? "",
      placeholder: amp ? (amp.kind === "amp" ? "Message Amp…" : "Message Claude…") : "Message rhobot…",
      onChange: (text) => drafts.set(draftOf, text),
      onSubmit: () => submit(),
      onFiles: (files) => attach(files),
      // An outside agent's thread is left alone: its unsent text goes nowhere but to that agent.
      ...(amp ? {} : { hints: askHints }),
    });
    setImages(trays.get(id()) ?? []);
    composer.focus();
    // The view is read when the server's stamp for this thread moves (and once now).
    const mine = id();
    // An outside thread is followed like a page: the server reads the agent and stamps what it got.
    // A switch reconnects the stream, which pushes the thread's current stamp at once: a stamp the shown (or loading)
    // view already has is not a change, so it reads nothing (a revisit of an unchanged thread makes no request).
    const stop = amp ? live(load, (run) => onPage(`${amp.kind}/${amp.id}`, run)) : live(load, (run) => (kick = run, on("thread", (d) => {
      const { id: of, stamp } = d as { id?: string; stamp?: string };
      if (of !== mine) return;
      if (stamp !== undefined && stamp === views.get(mine)?.stamp) return;
      if (stamp !== undefined && loading) return void (pending = stamp);
      run();
    })));
    let away = !looking();
    const look = () => {
      if (!looking()) return void (away = true);
      if (away) backAt = Date.now();
      away = false;
      seen();
    };
    logEl.addEventListener("scroll", seen, { passive: true });
    addEventListener("focus", look);
    addEventListener("blur", look);
    document.addEventListener("visibilitychange", look);
    return () => {
      gone = true;
      stop();
      removeEventListener("focus", look);
      removeEventListener("blur", look);
      document.removeEventListener("visibilitychange", look);
      follow?.stop();
      composer?.dispose();
    };
  });

  /** The words of an unsent message rhobot would have to guess about, read against the last few messages here. */
  const askHints = async (text: string): Promise<Hint[]> => {
    const context = items.filter((x) => x.kind === "msg" && x.text !== undefined).slice(-6)
      .map((x) => (x.kind === "msg" ? `${x.side === "in" ? "User" : "Assistant"}: ${(x.text ?? "").replace(/<[^>]*>/g, "").slice(0, 500)}` : "")).join("\n");
    const res = await post("/api/chat/feedforward", { text, context });
    return res.ok ? ((await res.json()) as { hints: Hint[] }).hints : [];
  };

  const setTray = (next: Att[]) => {
    trays.set(id(), next);
    setImages(next);
  };
  // Any file is taken (dropped, pasted or picked); the server saves it and the agent gets its path.
  const attach = (files: FileList | null | undefined) => {
    const list = [...(files ?? [])];
    for (const f of list) {
      // Only an image small enough to preview is read in; everything else goes to disk as a raw upload when sent.
      if (!/^image\/(png|jpeg|gif|webp)$/.test(f.type) || f.size > 8 * 1024 * 1024) {
        setTray([...(trays.get(id()) ?? []), { name: f.name || "file", url: "", file: f }]);
        continue;
      }
      const r = new FileReader();
      r.onload = () => setTray([...(trays.get(id()) ?? []), { name: f.name || "file", url: String(r.result) }]);
      r.readAsDataURL(f);
    }
    return list.length > 0;
  };
  let picker!: HTMLInputElement;

  const submit = () => {
    const typed = (composer?.value ?? "").trim();
    const pics = amp ? [] : images();
    if (!typed && pics.length === 0) return;
    // A new chat moves to its thread after the first send, so it takes one message at a time.
    if (!id() && outbox.some((o) => o.thread === "")) return;
    // A message opened from a to-do names it on its first line, so the log shows what it was about and the thread gets the note.
    const topic = amp ? undefined : todoTopic();
    const mark = amp ? undefined : bookmarkTopic();
    const head = [topic ? `↳ 할 일: ${topic.title}` : "", mark ? bookmarkLines(mark) : ""].filter((s) => s !== "").join("\n");
    const text = head ? `${head}\n${typed}` : typed;
    if (topic) setTodoTopic(undefined);
    // The open bookmark stays the context while it is open; the dragged part (all a note ever attaches), and a card asked about, is used once.
    if (mark?.kind === "card" || mark?.kind === "note") setBookmarkTopic(undefined);
    else if (mark?.quote) {
      const { quote: _used, ...rest } = mark;
      setBookmarkTopic(rest);
    }
    setTray([]);
    composer?.set("");
    drafts.set(id(), "");
    composer?.focus();
    dispatch(text, pics, topic?.path);
  };

  // Selecting words in rhobot's message puts them in front of the next instruction: a fast model writes replies fitting those
  // words (the bar and its input show at once, the replies follow), or type one.
  const [quote, setQuote] = createSignal<{ text: string; x: number; y: number } | undefined>(undefined);
  const [replies, setReplies] = createSignal<string[] | undefined>(undefined);
  let quoteBar: HTMLDivElement | undefined;
  let quoteInput: HTMLInputElement | undefined;
  let asked = "";
  const readSelection = () => {
    const s = window.getSelection();
    const text = s?.toString().trim() ?? "";
    const range = s !== null && s.rangeCount > 0 ? s.getRangeAt(0) : undefined;
    const msg = range?.commonAncestorContainer instanceof Element ? range.commonAncestorContainer : range?.commonAncestorContainer.parentElement;
    const out = msg?.closest("#log .msg.out");
    if (!range || text === "" || readOnly() || !out) return setQuote(undefined);
    const r = range.getBoundingClientRect();
    const picked = text.slice(0, 600);
    setQuote({ text: picked, x: Math.max(8, Math.min(r.left, window.innerWidth - 340)), y: r.bottom + 6 });
    if (asked === picked) return;
    asked = picked;
    setReplies(undefined);
    void post("/api/chat/quick-replies", { quote: picked, message: (out.querySelector(".text") ?? out).textContent ?? "" })
      .then(async (res) => (res.ok ? ((await res.json()) as { replies: string[] }).replies : []))
      .catch(() => [])
      .then((list) => {
        if (asked === picked) setReplies(list);
      });
  };
  const sendQuoted = (reply: string) => {
    const q = quote();
    if (!q || !reply.trim()) return;
    if (!id() && outbox.some((o) => o.thread === "")) return;
    setQuote(undefined);
    window.getSelection()?.removeAllRanges();
    dispatch(`${q.text.split("\n").map((l) => `> ${l}`).join("\n")}\n${reply.trim()}`, []);
  };
  onSettled(() => {
    const down = (e: MouseEvent) => {
      if (quoteBar?.contains(e.target as Node)) return;
      setQuote(undefined);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") setQuote(undefined);
    };
    const up = () => setTimeout(readSelection, 0);
    logEl.addEventListener("mouseup", up);
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    return () => {
      logEl.removeEventListener("mouseup", up);
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key);
    };
  });

  const dispatch = (text: string, pics: Att[], todoPath?: string) => {
    const from = id();
    const agent = from && info()?.agents !== undefined && pick() !== undefined && pick() !== info()?.agent ? pick() : undefined;
    setPick(undefined);
    // Answering means the messages were read: the line goes, and reading counts again.
    hold = false;
    drawLine(undefined);
    const key = ++outKey;
    const set = (change: Partial<Out>) => setOutbox(outbox.map((o) => (o.key === key ? { ...o, ...change } : o)));
    setOutbox([...outbox, { key, text, atts: pics, thread: from, seen: sentCount(text), state: "sending", note: "보내는 중" }]);
    follow?.toEnd();
    // Sends go out one after another so the thread receives them in the order they were typed.
    sendChain = sendChain.then(async () => {
      const fail = (why: string) => set({ state: "failed", note: `보내지 못했어: ${why}` });
      let res: Response;
      if (amp) {
        // Amp takes text only; the reply lands on its thread over the next minutes and shows as the view re-reads.
        try {
          res = await post(`/api/${amp.kind}/send`, { id: amp.id, text });
        } catch (err) {
          return fail(String(err));
        }
        if (!res.ok) {
          // A proxy's error page (HTML) says nothing in a status line: show its status instead of the markup.
          const body = (await res.text()).trim();
          return fail(body.startsWith("<") || body === "" ? `HTTP ${res.status}` : body.slice(0, 300));
        }
        set({ state: "sent", note: "보냈어" });
        if (!gone) void load();
        return;
      }
      try {
        const imgs = pics.filter(isPic).map((a) => a.url);
        const uploads: string[] = [];
        for (const a of pics) {
          if (!a.file) continue;
          set({ note: `${a.name} 올리는 중` });
          const up = await fetch(`/api/chat/upload?name=${encodeURIComponent(a.name)}`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: a.file });
          if (!up.ok) return fail(`${a.name}: ${await up.text()}`);
          uploads.push(((await up.json()) as { token: string }).token);
        }
        const todo = todoPath ? { todo: todoPath } : {};
        res = await post("/api/chat/send", from ? { threadId: from, text, images: imgs, uploads, ...todo, ...(agent === undefined ? {} : { agent }) } : { newThread: true, ...(debug() ? { fresh: true } : {}), text, images: imgs, uploads, ...todo });
      } catch (err) {
        return fail(String(err));
      }
      if (!res.ok) return fail(await res.text());
      const { threadId } = (await res.json()) as { threadId: string };
      set({ state: "sent", note: "보냈어", ...(from ? {} : { thread: threadId }) });
      if (!from) {
        if (route() === "/") navigate(`/threads/${encodeURIComponent(threadId)}`);
      }
      // The log may already show the message (the push beat this response), and then no repaint comes to settle it.
      if (!gone) settleOutbox();
      refresh();
    });
  };

  return (
    <div class="chat">
      <header>
        <h1>{title()}</h1>
        <Show when={(view()?.header.length ?? 0) > 0}><Head parts={view()?.header ?? []} /></Show>
        <WorkToggle busy={anyBusy()} />
      </header>
      <div class="log-wrap">
        <div id="log" ref={logEl}>
          <div class="rows" ref={rowsEl}>
            <Show when={(view()?.more ?? 0) > 0}>
              <button type="button" class="more-log" disabled={older()} onClick={() => void loadOlder()}>이전 대화 {view()?.more}개 더 보기</button>
            </Show>
            <Show when={id() !== "" && view() === undefined}>
              <div class="skeleton" aria-label="대화 읽는 중"><i /><i /><i /></div>
            </Show>
            <Show when={mySends().length === 0 && (id() === "" || view()?.log.length === 0) && !view()?.busy}>
              <p class="meta blank">{id() ? "아직 메시지가 없어." : "메시지를 보내면 새 대화가 시작돼."}</p>
            </Show>
            <Rows items={view()?.log ?? []} newFrom={newFrom()} onUnread={(item) => void markUnread(item)} />
            <For each={mySends()} keyed={(o: Out) => o.key}>{(o) => <Pending out={o()} />}</For>
            <Working draft={view()?.draft} now={view()?.now} busy={view()?.busy ?? false} />
          </div>
        </div>
        <Show when={away()}>
          <button type="button" class="to-end" title="맨 아래로" aria-label="맨 아래로" onClick={() => follow?.toEnd()}>↓</button>
        </Show>
      </div>
      <Show when={quote()}>
        {(q) => (
          // The input sits on top and the replies grow below it, so the input never moves when they arrive.
          <div class="quote-bar" ref={quoteBar} style={{ left: `${q().x}px`, top: `${Math.min(q().y, window.innerHeight - 96)}px` }}>
            <input
              ref={quoteInput}
              placeholder="이 부분에 대해…"
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.isComposing) {
                  e.preventDefault();
                  sendQuoted(e.currentTarget.value);
                }
              }}
            />
            <div class="quote-replies">
              <Show when={replies()} fallback={<span class="quote-wait" aria-label="답 고르는 중">…</span>}>
                {(list) => <For each={list()}>{(a) => <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => sendQuoted(a)}>{a}</button>}</For>}
              </Show>
            </div>
          </div>
        )}
      </Show>
      <div id="reqs">
        <For each={groupAsks(reqs())} keyed={(g: AskGroup) => g.key}>
          {(g) => <Asked group={g()} />}
        </For>
      </div>
      <form
        id="send"
        style={readOnly() ? { display: "none" } : undefined}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          if (attach(e.dataTransfer?.files)) e.preventDefault();
        }}
      >
        <Show when={todoTopic()}>
          {(t) => (
            <p class="topic">
              <span title={t().path}>↳ 할 일: {t().title}</span>
              <button type="button" aria-label="할 일 떼기" title="할 일 떼기" onClick={() => setTodoTopic(undefined)}>✕</button>
            </p>
          )}
        </Show>
        <Show when={bookmarkTopic()}>
          {(b) => (
            <p class="topic">
              <span title={b().text}>
                {b().kind === "note" ? "↳ 노트: " : b().kind === "card" ? "↳ 카드: " : b().kind === "mail" ? `↳ 메일: ${b().author ?? "?"} ` : `↳ X 북마크: @${b().author ?? "?"} `}
                {b().quote ? `“${b().quote!.slice(0, 60)}${b().quote!.length > 60 ? "…" : ""}”` : b().text.slice(0, 50)}
              </span>
              <button type="button" aria-label="떼기" title="떼기" onClick={() => setBookmarkTopic(undefined)}>✕</button>
            </p>
          )}
        </Show>
        <div class="attach" style={amp ? { display: "none" } : undefined}>
          <For each={images()}>
            {(a, i) => (
              <button type="button" title="remove" onClick={() => setTray(images().filter((_, j) => j !== i()))}>
                {isPic(a) ? <img src={a.url} /> : <span class="meta">📎 {a.name}</span>}
              </button>
            )}
          </For>
          <button type="button" title="파일 첨부" aria-label="파일 첨부" onClick={() => picker.click()}>📎</button>
          <Sketch onDone={(name, url) => setTray([...(trays.get(id()) ?? []), { name, url }])} />
          <input ref={picker} type="file" multiple style={{ display: "none" }} onChange={(e) => {
            attach(e.currentTarget.files);
            e.currentTarget.value = "";
          }} />
        </div>
        <div>
          <div class="composer" ref={box} title="Enter to send, Shift+Enter for a new line" />
          {/* Like T3 Code's composer: the model and usage sit inside the box, on the bottom row left of the send button. */}
          <div class="bar">
            <ComposerFoot info={info()} pick={pick()} onPick={(a) => setPick(a)} />
            <button class="send" aria-label="Send" title="Send">↑</button>
          </div>
        </div>
      </form>
    </div>
  );
}

export type AskGroup = { key: string; reqs: Req[]; stack?: Layer[] };
/** One entry of the open questions: a stack of deploy approvals, or a single request. */
export const Asked = (props: { group: AskGroup }) => (
  <Show when={props.group.stack} fallback={<Request req={props.group.reqs[0] as Req} />}>
    {(stack) => <Stack name={props.group.key} stack={stack()} reqs={props.group.reqs} />}
  </Show>
);

/** An open request: the first line of the question (the rest folds, a deploy approval carries a long diffstat), its answer controls and a close button. */
export function Request(props: { req: Req }) {
  let input!: HTMLInputElement;
  const lines = createMemo(() => {
    const [head = "", ...rest] = props.req.question.split("\n");
    return { head, more: rest.join("\n").trim() };
  });
  const [busy, setBusy] = createSignal(false);
  // Optimistic: the request leaves the list on click; a failure brings it back with a toast.
  const done = async (res: Response) => {
    if (!res.ok) {
      setBusy(false);
      toast(await res.text());
    }
    refresh();
  };
  const answer = async (text: string, _choice: boolean) => {
    if (!text.trim()) return;
    setBusy(true);
    await done(await post("/api/requests/answer", { id: props.req.id, text }));
  };
  const close = async () => {
    setBusy(true);
    await done(await post("/api/requests/close", { id: props.req.id }));
  };
  return (
    <div class="item" hidden={busy()}>
      <Show when={lines().more} fallback={<div class="q">{lines().head}</div>}>
        <details>
          <summary class="q">{lines().head}</summary>
          <pre>{lines().more}</pre>
        </details>
      </Show>
      <p>
        <Show
          when={props.req.kind === "decision"}
          fallback={
            <>
              <input ref={input} size="40" onKeyDown={(e) => { if (e.key === "Enter" && !e.isComposing) void answer(input.value, false); }} /> <button type="button" disabled={busy()} onClick={() => void answer(input.value, false)}>Send</button>
            </>
          }
        >
          <For each={props.req.options ?? []}>
            {(o) => (
              <button type="button" disabled={busy()} onClick={() => void answer(o, true)}>
                {o}
              </button>
            )}
          </For>
        </Show>{" "}
        <button type="button" disabled={busy()} onClick={() => void close()}>
          닫기
        </button>
      </p>
    </div>
  );
}
