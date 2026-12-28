import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { formatText } from "../format.ts";
import type { CallGroup, EventCard, Field, FileRow, HeadPart, Item, ItemOf, Step, ThreadRef } from "../log-types.ts";
import { madeOpener, post } from "./api.ts";
import { CardDeck } from "./cards.tsx";

/**
 * A conversation's rows. Each item keeps its own row for as long as its id is in the log: a new message adds a row and a
 * changed one updates in place, so an opened fold, a selection or a loaded image is never lost to a refresh.
 */
const KST = "Asia/Seoul";
const clock = (at: string) => new Date(at).toLocaleTimeString("ko-KR", { timeZone: KST, hour: "numeric", minute: "2-digit" });
const full = (at: string) => new Date(at).toLocaleString("ko-KR", { timeZone: KST });
const day = (at: string) => new Date(at).toLocaleDateString("ko-KR", { timeZone: KST, year: "numeric", month: "long", day: "numeric", weekday: "short" });

/** The items of a fresh read, with every item that did not change handed back as the object already drawn (its row is not touched). */
export function reuse<T extends { id: string }>(prev: readonly T[], next: T[]): T[] {
  const old = new Map(prev.map((x) => [x.id, x]));
  return next.map((x) => {
    const o = old.get(x.id);
    return o !== undefined && JSON.stringify(o) === JSON.stringify(x) ? o : x;
  });
}

/** Bare links show the linked page's title once the panel server has read it (the short URL stays on failure). */
type Preview = { title: string | null; author: string | null; ko?: string | null };
const linkTitles = new Map<string, Promise<Preview | undefined>>();
let asking: string[] = [];
/** Links found in one paint are asked for in one request. */
function preview(href: string): Promise<Preview | undefined> {
  const known = linkTitles.get(href);
  if (known) return known;
  if (asking.length === 0) batch = new Promise((resolve) => setTimeout(() => {
    const urls = asking;
    asking = [];
    void post("/api/link-titles", { urls }).then((r) => (r.ok ? (r.json() as Promise<Record<string, Preview>>) : {})).catch(() => ({})).then(resolve);
  }, 0));
  asking.push(href);
  const job = batch.then((m) => m[href]);
  linkTitles.set(href, job);
  return job;
}
let batch: Promise<Record<string, Preview>> = Promise.resolve({});

/** A tweet reads like a quoted chat line: "<b>@user</b>: words", in Korean when translated (the original on hover). */
function titleLinks(root: HTMLElement) {
  for (const a of root.querySelectorAll<HTMLAnchorElement>("a[data-autolink]")) {
    const href = a.getAttribute("href") ?? "";
    if (href === "") continue;
    void preview(href).then((p) => {
      if (!p?.title) return;
      if (p.author) {
        const who = document.createElement("b");
        who.textContent = p.author;
        a.replaceChildren(who, `: ${p.ko || p.title}`);
        a.classList.add("quote-link");
        if (p.ko) a.title = `${p.title}\n${href}`;
      } else a.textContent = p.title;
    });
  }
}

export function Words(props: { text: string; format: "telegram" | "user" | "markdown" }) {
  let el!: HTMLDivElement;
  const html = createMemo(() => formatText(props.text, props.format));
  createEffect(html, (markup) => {
    el.innerHTML = markup;
    titleLinks(el);
  });
  return <div class={`text${props.format === "markdown" ? " md" : ""}`} ref={el} />;
}

/** An A2UI surface (show_ui), painted by the shared surface script. What is being typed in it is not painted over. rev: none for a sample, whose values are not kept. */
export function Surface(props: { id: string; rev: number | undefined; components: unknown[]; dataModel: unknown }) {
  let el!: HTMLDivElement;
  const json = createMemo(() => JSON.stringify({ rev: props.rev, components: props.components, dataModel: props.dataModel }));
  const paint = (next: string) => {
    if (el.dataset.json === next) return;
    el.dataset.json = next;
    renderSurface(el);
  };
  createEffect(json, (next) => {
    const typing = el.contains(document.activeElement) && document.activeElement?.matches("input,textarea,select");
    if (typing) document.activeElement?.addEventListener("blur", () => paint(json()), { once: true });
    else paint(next);
  });
  return <div class="surface" data-surface={props.id} ref={el} />;
}

export function Fields(props: { list: Field[] }) {
  return (
    <dl class="fields">
      <For each={props.list} keyed={false}>
        {(f) => (
          <>
            <dt>{f().k}</dt>
            <dd>{f().v}</dd>
          </>
        )}
      </For>
    </dl>
  );
}

/** A fold whose inside is made only once it is opened: a long thread holds hundreds of them. */
export function Fold(props: { class: string; head: unknown; title?: string; children: unknown }) {
  const [open, setOpen] = createSignal(false);
  return (
    <details class={props.class} onToggle={(e: Event & { currentTarget: HTMLDetailsElement }) => { if (e.target === e.currentTarget) setOpen(e.currentTarget.open); }}>
      <summary title={props.title}>{props.head as never}</summary>
      <Show when={open()}>{props.children as never}</Show>
    </details>
  );
}

function StepRow(props: { step: Step }) {
  const target = () => props.step.target || props.step.preview?.split("\n")[0];
  return (
    <li>
      <Fold
        class="step"
        head={
          <>
            <span class="ic">{props.step.icon}</span>
            <span class="verb">{props.step.title}</span>
            <Show when={target()}>{(t) => <code>{t()}</code>}</Show>
            <For each={props.step.chips ?? []} keyed={false}>{(c) => <code>{c()}</code>}</For>
            <Show when={props.step.mark}>{(m) => <span class={`tone-${props.step.tone ?? "none"}`}>{m()}</span>}</Show>
          </>
        }
      >
        <Show when={props.step.preview}>{(p) => <pre>{p()}</pre>}</Show>
        <Fields list={props.step.fields} />
      </Fold>
      <Show when={props.step.result}>{(r) => <p class="step-result">{r()}</p>}</Show>
      <Show when={props.step.shot}>{(s) => <img class="shot" loading="lazy" alt="화면 사진" src={s()} />}</Show>
    </li>
  );
}

function FileLine(props: { file: FileRow }) {
  return (
    <li>
      <Fold
        class="step"
        title={props.file.path}
        head={
          <>
            <code class={`tone-${props.file.tone ?? "none"}`}>{props.file.name}</code>
            <Show when={props.file.tone} fallback={<span class="meta">읽음</span>}>
              <span class="tone-add">+{props.file.plus}</span>
              <span class="tone-remove">−{props.file.minus}</span>
            </Show>
          </>
        }
      >
        <Fields list={props.file.edits} />
      </Fold>
    </li>
  );
}

const Steps = (props: { list: Step[] }) => (
  <Show when={props.list.length > 0}>
    <ul class="steps">
      <For each={props.list} keyed={false}>{(s) => <StepRow step={s()} />}</For>
    </ul>
  </Show>
);

function Group(props: { group: CallGroup }) {
  return (
    <section>
      <h4>{props.group.icon} {props.group.title} <span class="meta">{props.group.count}</span></h4>
      <Steps list={props.group.steps} />
      <For each={props.group.dirs ?? []} keyed={false}>
        {(d) => (
          <>
            <p class="dir">{d().dir}</p>
            <ul class="steps">
              <For each={d().files} keyed={false}>{(f) => <FileLine file={f()} />}</For>
            </ul>
          </>
        )}
      </For>
      <Steps list={props.group.after ?? []} />
    </section>
  );
}

/** A turn's tool calls as one quiet line ("코드 작업 · 웹 조사 · 12단계"); the steps open under it, each opening to its input. */
export function Calls(props: { count: number; failed: number; groups: CallGroup[] }) {
  const names = () => {
    const all = [...new Set(props.groups.map((g) => g.title))];
    return all.length > 3 ? `${all.slice(0, 3).join(" · ")} 외 ${all.length - 3}` : all.join(" · ");
  };
  return (
    <Fold
      class="run"
      head={
        <>
          <span class="names">{names()}</span>
          <span>{props.count}단계</span>
          <Show when={props.failed > 0}><span class="tone-remove">실패 {props.failed}</span></Show>
        </>
      }
    >
      <div class="run-body">
        <For each={props.groups} keyed={false}>{(g) => <Group group={g()} />}</For>
      </div>
    </Fold>
  );
}

/** A coding task's tool calls: while it runs its last steps show as they come; all of them fold under the line below. */
function Job(props: { item: ItemOf<"job"> }) {
  return (
    <div class="job">
      <p class="job-head" role="status">
        <Show when={props.item.recent}><i class="pulse" /></Show>
        <b>🛠️ {props.item.title}</b>
        <span class="meta">{props.item.recent ? `코딩 작업 중 · ${clock(props.item.startedAt)} 시작` : "코딩 작업 끝"}</span>
      </p>
      <Show when={props.item.progress}>{(p) => <p>{p().text} <span class="meta">{clock(p().at)}</span></p>}</Show>
      <Steps list={props.item.recent ?? []} />
      <Show when={props.item.count > 0} fallback={<Show when={props.item.recent}><p class="meta">아직 부른 도구가 없어.</p></Show>}>
        <Calls count={props.item.count} failed={props.item.failed} groups={props.item.groups} />
      </Show>
    </div>
  );
}

function Event(props: { event: EventCard }) {
  return (
    <div class="event">
      <Show when={props.event.title}>{(t) => <p class="event-title">{t()}</p>}</Show>
      <Fields list={props.event.fields} />
      <Show when={props.event.link}>{(l) => <a href={l()} target="_blank" rel="noreferrer">열기 ↗</a>}</Show>
      <Fold class="raw" head="JSON"><pre>{props.event.raw}</pre></Fold>
    </div>
  );
}

const ThreadLink = (props: { to: ThreadRef }) => <a href={`/threads/${encodeURIComponent(props.to.id)}`}>{props.to.title}</a>;

/** What a row can do beyond showing itself. onUnread: the reader wants this message and all after it unread again. */
type RowActs = { onUnread?: (item: ItemOf<"msg">) => void };

function Message(props: { item: ItemOf<"msg"> } & RowActs) {
  return (
    <div data-ev={props.item.id} class={`msg ${props.item.side}${props.item.reacts.length > 0 ? " reacted" : ""}${props.item.deploy ? " deploy" : ""}`}>
      <Show
        when={props.item.deploy}
        fallback={
          <>
            <Show when={props.item.text}>{(t) => <Words text={t()} format={props.item.format} />}</Show>
            <Show when={props.item.cards}>{(c) => <CardDeck message={props.item.id} cards={c().list} seen={c().seen} />}</Show>
            <Show when={props.item.event}>{(e) => <Event event={e()} />}</Show>
          </>
        }
      >
        {(d) => (
          <>
            <div class="deploy-head">{d().head}</div>
            <div class="text">{d().body}</div>
            <Show when={d().fields.length > 0}><Fields list={d().fields.map(([k, v]) => ({ k, v }))} /></Show>
            <Show when={d().below}>
              {(below) => (
                <Fold class="below" head={`아래 ${below().length}층`}>
                  <For each={below()} keyed={false}>
                    {(l) => <div class="layer"><code>{l().line}</code><Fields list={l().fields.map(([k, v]) => ({ k, v }))} /></div>}
                  </For>
                </Fold>
              )}
            </Show>
          </>
        )}
      </Show>
      <For each={props.item.files} keyed={false}>{(f) => <span class="file-chip">📎 {f()}</span>}</For>
      {/* A picture of its first moment, to press: player.ts opens it in a window. Not a <video>, each of which would load its file. */}
      <Show when={props.item.download?.video}>
        {(src) => <a class="film" href={src()} data-name={props.item.download?.name} data-stream={props.item.download?.stream}draggable="false" aria-label={`${props.item.download?.name ?? "영상"} 재생`}><img src={props.item.download?.still} loading="lazy" alt="" draggable="false" /><i aria-hidden="true" /></a>}
      </Show>
      <Show when={props.item.download}>{(f) => <a class="file-chip" href={f().href} download={f().name}>📎 {f().name} 받기</a>}</Show>
      <For each={props.item.images} keyed={false}>{(src) => <img class="shot" loading="lazy" alt="첨부 이미지" src={src()} />}</For>
      <Show when={props.item.at}>
        {(at) => (
          <div class="meta" title={`${full(at())} · ${props.item.type ?? ""}`}>
            <Show when={props.item.origin}>{(o) => <>↳ {o().moved ? "이전됨 · " : ""}<ThreadLink to={o()} /> · </>}</Show>
            {clock(at())}
            <Show when={props.item.said && props.onUnread !== undefined}> · <button type="button" class="unread-from" onClick={() => props.onUnread?.(props.item)}>안 읽음으로</button></Show>
          </div>
        )}
      </Show>
      <Show when={props.item.reacts.length > 0}>
        <div class="reacts"><For each={props.item.reacts}>{(r) => <span>{r}</span>}</For></div>
      </Show>
    </div>
  );
}

function System(props: { item: ItemOf<"sys"> }) {
  const folds = () => props.item.detail !== undefined || props.item.event !== undefined || props.item.text !== undefined;
  const line = () => (
    <>
      <Show when={props.item.moved}>{(m) => <>↳ 이전됨 · {m().title} · </>}</Show>
      <Show when={props.item.from}>{(f) => <>↳ 파견 결과 · <ThreadLink to={f()} /> · </>}</Show>
      <For each={props.item.parts} keyed={false}>{(p) => (p().as === "code" ? <code>{p().t}</code> : <span class={p().as}>{p().t}</span>)}</For>
      {props.item.parts.length > 0 ? " · " : ""}{clock(props.item.at)}
    </>
  );
  const tip = () => `${full(props.item.at)} · ${props.item.type}`;
  return (
    <div class={`sys ${props.item.tone ?? ""}`}>
      <Show when={folds()} fallback={<span class="pill" title={tip()}>{line()}</span>}>
        <Fold class="sys-fold" title={tip()} head={<span class="pill">{line()}</span>}>
          <div class="sysbody">
            <Show when={props.item.text}>{(t) => <Words text={t()} format="telegram" />}</Show>
            <Show when={props.item.detail?.text}>{(t) => <div class="text">{t()}</div>}</Show>
            <Show when={props.item.detail?.list}>{(l) => <ul><For each={l()}>{(x) => <li>{x}</li>}</For></ul>}</Show>
            <Show when={props.item.detail?.pre}>{(p) => <pre>{p()}</pre>}</Show>
            <Show when={props.item.event}>{(e) => <Event event={e()} />}</Show>
          </div>
        </Fold>
      </Show>
    </div>
  );
}

const HANDOFF = { running: "새 세션으로 넘기는 중", done: "✓ 새 세션으로 넘겼어", failed: "⚠ 새 세션으로 넘기지 못했어" };

/** One row. An id never changes kind, so the kind is read once. */
export function Row(props: { item: Item } & RowActs) {
  const as = <K extends Item["kind"]>() => props.item as ItemOf<K>;
  switch (props.item.kind) {
    case "day": return <div class="day-rule" role="separator"><span>{day(as<"day">().at)}</span></div>;
    case "msg": return <Message item={as<"msg">()} onUnread={props.onUnread} />;
    case "sys": return <System item={as<"sys">()} />;
    case "usage": return <div class="usage-rule" title={`${full(as<"usage">().at)} · 컨텍스트 사용률`}><hr /><span class="meta">{Math.round(as<"usage">().ratio * 100)}%</span></div>;
    case "calls": return <Calls count={as<"calls">().count} failed={as<"calls">().failed} groups={as<"calls">().groups} />;
    case "job": return <Job item={as<"job">()} />;
    case "handoff": return <div class={`sys ${as<"handoff">().state === "failed" ? "bad" : ""}`}><span class="pill"><Show when={as<"handoff">().state === "running"}><i class="spin" /></Show>{HANDOFF[as<"handoff">().state]}</span></div>;
    case "surface": return (
      // One with a window is there, not here too: two of the same would each hold their own half of what is set in them.
      <Show
        when={as<"surface">().window !== undefined ? madeOpener() : undefined}
        fallback={<Surface id={as<"surface">().surface} rev={as<"surface">().rev} components={as<"surface">().components} dataModel={as<"surface">().dataModel} />}
      >
        {(o) => <p class="made"><button type="button" onClick={() => o().open(as<"surface">().surface)}>{as<"surface">().window} 창으로 가기</button></p>}
      </Show>
    );
    case "note": return <p class="meta">{as<"note">().text}</p>;
  }
}

/** newFrom: the id of the first message the reader has not seen; the "새 메시지" line sits above it. */
export const Rows = (props: { items: Item[]; newFrom?: string } & RowActs) => (
  <For each={props.items} keyed={(x: Item) => x.id}>
    {(x) => (
      <>
        <Show when={props.newFrom !== undefined && props.newFrom === x().id}><div class="new-rule" role="separator">새 메시지</div></Show>
        <Row item={x()} onUnread={props.onUnread} />
      </>
    )}
  </For>
);

/** What the running turn is doing, where its answer will land: the progress it is writing, else the step it is on. */
export function Working(props: { draft?: string | true; now?: string; busy: boolean }) {
  return (
    <>
      <Show when={typeof props.draft === "string" ? props.draft : undefined}>{(d) => <div class="msg out draft"><Words text={d()} format="telegram" /></div>}</Show>
      <Show when={props.busy || props.draft === true}>
        <p class="working" role="status"><i class="pulse" />{props.draft === true ? "답 쓰는 중" : (props.now ?? "생각하는 중")}</p>
      </Show>
    </>
  );
}

/** The line beside a conversation's title. */
export const Head = (props: { parts: HeadPart[] }) => (
  <span class="agent">
    <For each={props.parts} keyed={false}>
      {(p, i) => (
        <>
          {i > 0 ? " · " : ""}
          <Show when={p().href} fallback={p().strong ? <b title={p().title}>{p().t}</b> : <span title={p().title}>{p().t}</span>}>
            {(h) => <a href={h()} {...(h().startsWith("/") ? {} : { target: "_blank", rel: "noopener" })}>{p().t}</a>}
          </Show>
        </>
      )}
    </For>
  </span>
);
