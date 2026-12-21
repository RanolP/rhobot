import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { bookmarkLines, bookmarkTopic, debug, every, getJson, live, navigate, on, post, refresh, route, setBookmarkTopic, setTodoTopic, todoTopic } from "./api.ts";
import { type Composer, createComposer } from "./composer.ts";
import { Sketch } from "./sketch.tsx";

export type Req = { id: string; threadId?: string; threadTitle?: string; kind: "input" | "decision"; question: string; options?: string[] };
type Limit = { type: string; percent: number; resetsAt?: string; status?: string; at?: string };
/** agents: set on an ended thread, the agents it may reopen on (its own resumes the session, another continues from a compacted handoff). */
type ComposerInfo = { agent?: string; model?: string; limits: Limit[]; agents?: { id: string; model: string }[] };
type View = { id: string; stamp?: string; title: string; open: boolean; header: string; log: string; requests: Req[]; kind?: "dispatch"; composer?: ComposerInfo };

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

/** Bare links in messages show the linked page's title once the panel server has read it (the short URL stays on failure). */
type Preview = { title: string | null; author: string | null; ko?: string | null };
const linkTitles = new Map<string, Promise<Preview | undefined>>();
/** A tweet reads like a quoted chat line: "<b>@user</b>: words", in Korean when translated (the original on hover). */
function titleLinks(root: HTMLElement) {
  const anchors = [...root.querySelectorAll<HTMLAnchorElement>("a[data-autolink]")];
  // Every link not asked yet goes in one request.
  const fresh = [...new Set(anchors.map((a) => a.getAttribute("href") ?? "").filter((h) => h !== "" && !linkTitles.has(h)))];
  if (fresh.length > 0) {
    const batch = post("/api/link-titles", { urls: fresh })
      .then((r): Promise<Record<string, Preview>> | Record<string, Preview> => (r.ok ? (r.json() as Promise<Record<string, Preview>>) : {}))
      .catch((): Record<string, Preview> => ({}));
    for (const h of fresh) linkTitles.set(h, batch.then((m) => m[h]));
  }
  anchors.forEach((a) => {
    const href = a.getAttribute("href") ?? "";
    const job = linkTitles.get(href);
    if (!job) return;
    void job.then((p) => {
      if (!p?.title) return;
      if (p.author) {
        const who = document.createElement("b");
        who.textContent = p.author;
        a.replaceChildren(who, `: ${p.ko || p.title}`);
        a.classList.add("quote-link");
        if (p.ko) a.title = `${p.title}\n${href}`;
      } else a.textContent = p.title;
    });
  });
}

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
type Out = { text: string; thread: string; seen: number; state: "sending" | "sent" | "failed"; el: HTMLElement };
const outbox: Out[] = [];
let sendChain = Promise.resolve();
/** The last view each thread showed, and the last one on screen: a switched-to thread paints from them at once instead of passing through an empty "New chat" until its first fetch. */
const views = new Map<string, View>();
let shown: View | undefined;
/** How many of a thread's latest log entries the view asks for; "이전 대화 더 보기" grows it a page at a time. */
const PAGE = 150;
/** An Amp thread's items per page (the server's AMP_PAGE): its tool cards weigh far more than a rhobot entry. */
const AMP_STEP = 30;
const tails = new Map<string, number>();

/** An outside agent's conversation shown in this view: an Amp thread or a Claude Code cloud session, read and sent to through the server's /api/page/<kind>/<id> and /api/<kind>/send. */
type Ext = { kind: "amp" | "cc"; id: string };

/** An outside thread's page as a thread view: no requests (the other agent keeps those itself); the composer foot names the thread's model when known. */
async function extView(ext: Ext, n: number): Promise<View | undefined> {
  const p = await getJson<{ title: string; header?: string; html: string; composer?: ComposerInfo }>(`/api/page/${ext.kind}/${encodeURIComponent(ext.id)}?n=${n}`);
  return p ? { id: `${ext.kind}:${ext.id}`, title: p.title, open: true, header: p.header ?? "", log: p.html, requests: [], ...(p.composer ? { composer: p.composer } : {}) } : undefined;
}

function bubble(text: string, atts: Att[]): HTMLElement {
  const images = atts.filter(isPic).map((a) => a.url);
  const names = atts.filter((a) => !isPic(a)).map((a) => `📎 ${a.name}`);
  if (names.length) text = [text, ...names].filter((s) => s !== "").join("\n");
  const el = document.createElement("div");
  el.className = "msg in pending";
  const meta = document.createElement("div");
  meta.className = "meta";
  meta.textContent = "sending...";
  const body = document.createElement("div");
  body.className = "text";
  body.textContent = text;
  el.append(meta, body);
  for (const url of images) {
    const img = document.createElement("img");
    img.className = "shot";
    img.src = url;
    el.append(img);
  }
  return el;
}

/** One chat: a thread's log, its open requests and the composer; without id, a new chat whose first send opens the thread. */
export function ThreadView(props: { id?: string; amp?: string; cc?: string }) {
  // An Amp thread (amp: its T-… id) or a Claude cloud session (cc: its rt_… remote task id) shows in this same view: its log is
  // read from and its messages sent through that agent.
  const amp: Ext | undefined = props.amp ? { kind: "amp", id: props.amp } : props.cc ? { kind: "cc", id: props.cc } : undefined;
  const id = () => (amp ? `${amp.kind}:${amp.id}` : props.id ?? "");
  const step = amp ? AMP_STEP : PAGE;
  const [title, setTitle] = createSignal(id() ? (views.get(id()) ?? shown)?.title ?? "" : "New chat");
  const [header, setHeader] = createSignal("");
  const [reqs, setReqs] = createSignal<Req[]>([]);
  // A dispatch (파견) page is read only: the fork takes no messages, its parent thread does.
  const [readOnly, setReadOnly] = createSignal(false);
  const [images, setImages] = createSignal<Att[]>([]);
  const [info, setInfo] = createSignal<ComposerInfo | undefined>((props.id ? views.get(props.id) : undefined)?.composer);
  // The agent an ended thread reopens on, when the user picked one other than its own.
  const [pick, setPick] = createSignal<string | undefined>(undefined);
  let logEl!: HTMLDivElement;
  let box!: HTMLDivElement;
  let composer: Composer | undefined;
  let logHtml = "";
  let first = true;
  let gone = false;
  // A view read in flight, the stamp the stream pushed meanwhile, and the stream's run (to read again when they differ).
  let loading = false;
  let pending: string | undefined;
  let kick: (() => void) | undefined;
  let composerRead = false;

  const sentCount = (text: string) => [...logEl.querySelectorAll(".msg.in > .text")].filter((e) => e.textContent === text).length;
  const settleOutbox = () => {
    for (let i = outbox.length - 1; i >= 0; i--) {
      const o = outbox[i] as Out;
      if (o.thread === id() && o.state === "sent" && sentCount(o.text) > o.seen) {
        outbox.splice(i, 1);
        o.el.remove();
      }
    }
    for (const o of outbox) if (o.thread === id()) logEl.append(o.el);
  };
  // A surface is repainted only when its data changed, so what is typed into it survives the refresh; opened system events stay open.
  const mountLog = (html: string) => {
    const old = new Map<string, HTMLElement>();
    logEl.querySelectorAll<HTMLElement>(".surface").forEach((e) => old.set(e.dataset.surface ?? "", e));
    const opened = new Set([...logEl.querySelectorAll<HTMLDetailsElement>("details[data-ev][open]:not([data-auto])")].map((d) => d.dataset.ev));
    logEl.innerHTML = html;
    titleLinks(logEl);
    // The earlier part of a long thread: a page more, with the place being read kept where it was.
    logEl.querySelector<HTMLButtonElement>("[data-more-log]")?.addEventListener("click", (e) => {
      (e.currentTarget as HTMLButtonElement).disabled = true;
      tails.set(id(), (tails.get(id()) ?? step) + step);
      const fromBottom = logEl.scrollHeight - logEl.scrollTop;
      void load().then(() => { logEl.scrollTop = logEl.scrollHeight - fromBottom; });
    });
    logEl.querySelectorAll<HTMLDetailsElement>("details[data-ev]").forEach((d) => { if (opened.has(d.dataset.ev)) d.open = true; });
    logEl.querySelectorAll<HTMLElement>(".surface").forEach((e) => {
      const o = old.get(e.dataset.surface ?? "");
      if (o && o.dataset.json === e.dataset.json) e.replaceWith(o);
      else {
        // A surface that grew (a running turn's tool calls) keeps which tab or modal was open.
        if (o) Object.assign(e, { _tab: (o as { _tab?: unknown })._tab, _open: (o as { _open?: unknown })._open });
        renderSurface(e);
      }
    });
    settleOutbox();
  };
  const paint = (v: View, own: boolean) => {
    setTitle(v.title);
    setHeader(v.header);
    setReadOnly(own && v.kind === "dispatch");
    document.title = `${v.title} · rhobot`;
    // Another thread's view only bridges the switch: its requests are not this thread's.
    setReqs(own ? v.requests : []);
    if (own) setInfo(v.composer);
    const typing = (document.activeElement as Element | null)?.closest?.(".surface");
    if (v.log !== logHtml && !typing) {
      const stick = first || logEl.scrollTop + logEl.clientHeight >= logEl.scrollHeight - 40;
      logHtml = v.log;
      mountLog(v.log);
      if (stick) logEl.scrollTop = logEl.scrollHeight;
    }
  };
  const load = async () => {
    if (!id()) {
      // A new chat has no view: its footer shows the default agent's model, read once per visit (it does not move while you type).
      if (composerRead) return;
      const c = await getJson<ComposerInfo>("/api/composer");
      if (c && !gone) {
        composerRead = true;
        setInfo(c);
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
    views.set(id(), v);
    shown = v;
    paint(v, true);
    first = false;
  };

  onSettled(() => {
    if (id()) {
      if (amp) delete document.body.dataset.thread;
      else document.body.dataset.thread = id();
      const cached = views.get(id());
      const bridge = cached ?? shown;
      if (bridge) paint(bridge, cached !== undefined);
    } else {
      shown = undefined;
      delete document.body.dataset.thread;
      document.title = "New chat · rhobot";
      logEl.innerHTML = "<p>Send a message to start a thread.</p>";
      settleOutbox();
    }
    const draftOf = id();
    composer = createComposer(box, {
      value: drafts.get(draftOf) ?? "",
      placeholder: amp ? (amp.kind === "amp" ? "Message Amp…" : "Message Claude…") : "Message rhobot…",
      onChange: (text) => drafts.set(draftOf, text),
      onSubmit: () => submit(),
      onFiles: (files) => attach(files),
    });
    setImages(trays.get(id()) ?? []);
    composer.focus();
    // The view is read when the server's stamp for this thread moves (and once now).
    const mine = id();
    // Amp has no push stream here: its thread is re-read on a timer (the server caches the CLI read and reads a thread it
    // just sent to every few seconds).
    // A switch reconnects the stream, which pushes the thread's current stamp at once: a stamp the shown (or loading)
    // view already has is not a change, so it reads nothing (a revisit of an unchanged thread makes no request).
    const stop = amp ? every(4000, load) : live(load, (run) => (kick = run, on("thread", (d) => {
      const { id: of, stamp } = d as { id?: string; stamp?: string };
      if (of !== mine) return;
      if (stamp !== undefined && stamp === views.get(mine)?.stamp) return;
      if (stamp !== undefined && loading) return void (pending = stamp);
      run();
    })));
    return () => {
      gone = true;
      stop();
      composer?.dispose();
    };
  });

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
    // The open bookmark stays the context while it is open; only the dragged part is used once.
    if (mark?.quote) {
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
    if (!from) logEl.querySelectorAll(":scope > p").forEach((p) => p.remove());
    const agent = from && info()?.agents !== undefined && pick() !== undefined && pick() !== info()?.agent ? pick() : undefined;
    setPick(undefined);
    const o: Out = { text, thread: from, seen: sentCount(text), state: "sending", el: bubble(text, pics) };
    outbox.push(o);
    logEl.append(o.el);
    logEl.scrollTop = logEl.scrollHeight;
    // Sends go out one after another so the thread receives them in the order they were typed.
    sendChain = sendChain.then(async () => {
      const meta = o.el.querySelector(".meta") as HTMLElement;
      const fail = (why: string) => {
        o.state = "failed";
        o.el.classList.add("failed");
        meta.textContent = `failed: ${why}`;
      };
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
        o.state = "sent";
        meta.textContent = "sent";
        if (!gone) void load();
        return;
      }
      try {
        const imgs = pics.filter(isPic).map((a) => a.url);
        const uploads: string[] = [];
        for (const a of pics) {
          if (!a.file) continue;
          meta.textContent = `uploading ${a.name}…`;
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
      o.state = "sent";
      meta.textContent = "sent";
      const { threadId } = (await res.json()) as { threadId: string };
      if (!from) {
        o.thread = threadId;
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
        <span style={{ display: "contents" }} innerHTML={header()} />
      </header>
      <div id="log" ref={logEl} />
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
        <For each={reqs()} keyed={(r: Req) => r.id}>
          {(r) => <Request req={r()} />}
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
                {b().kind === "mail" ? `↳ 메일: ${b().author ?? "?"} ` : `↳ X 북마크: @${b().author ?? "?"} `}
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
