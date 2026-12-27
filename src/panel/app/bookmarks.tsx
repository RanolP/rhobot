import { createEffect, createSignal, For, onCleanup, onSettled, Show } from "solid-js";
import { bookmarkTopic, getJson, onPage, setBookmarkTopic, tellLine } from "./api.ts";

/** One untriaged bookmark from the local copy (inboxBookmarks): ko is rhobot's Korean draft of a foreign post. */
type Bookmark = { id: string; url: string; author?: string; name?: string; date?: string; text: string; ko?: string };
/** Bookmarks in and out per day, newest first (bookmarkFlow); it comes with the list's first page. */
type Flow = { waiting: number; addedSince?: string; days: { day: string; added: number; removed: number }[] };
/** Agent runs rhobot's X tools spent on the user's Grok Bot plan, newest day first (GrokBotUsage.summary). */
type GrokBot = { days: { day: string; runs: number; silent: number; kinds: Record<string, number> }[]; blocked?: string; reported?: { at: string; percent?: number; resetsAt?: string } };
type Page = { left: number; matched: number; rows: Bookmark[]; flow?: Flow; grokBot?: GrokBot };

const KIND_LABELS: Record<string, string> = { search: "X 검색", read: "북마크 읽기", remove: "북마크 빼기", edit: "북마크 편집" };

/** Grok Bot runs per day: how hard rhobot leans on the plan, what for, and whether the Bot is out. */
function GrokBotGraph(props: { usage: GrokBot }) {
  const days = () => [...props.usage.days].reverse();
  const top = () => Math.max(1, ...days().map((d) => d.runs));
  const bar = (n: number) => (n === 0 ? 0 : Math.max(1, (n / top()) * 40));
  const label = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8))}`;
  const kinds = (d: GrokBot["days"][number]) => Object.entries(d.kinds).map(([k, n]) => `${KIND_LABELS[k] ?? k} ${n}`).join(", ");
  const today = () => props.usage.days[0];
  const week = () => props.usage.days.slice(0, 7).reduce((sum, d) => sum + d.runs, 0);
  const time = (iso: string) => new Date(iso).toLocaleString("ko-KR", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
  const reported = () => {
    const r = props.usage.reported;
    if (r === undefined || (r.resetsAt !== undefined && Date.parse(r.resetsAt) < Date.now())) return "";
    return ` · ${time(r.at)} 기준 ${r.percent ?? 100}% 씀${r.resetsAt ? `, ${time(r.resetsAt)} 초기화` : ""}`;
  };
  return (
    <figure class="xb-flow">
      <figcaption class="meta">
        Grok Bot 호출 오늘 <b>{today()?.runs ?? 0}번</b>
        {today() && today()!.runs > 0 ? ` (${kinds(today()!)}${today()!.silent > 0 ? `, 무응답 ${today()!.silent}` : ""})` : ""} · 7일 {week()}번{reported()}
        {props.usage.blocked !== undefined ? <b class="del"> · 호출 멈춤</b> : ""}
      </figcaption>
      <svg viewBox={`0 0 ${days().length * 10} 42`} preserveAspectRatio="none" role="img" aria-label={`최근 ${days().length}일 동안 날마다 Grok Bot을 부른 횟수`} style={{ height: "42px" }}>
        <For each={days()}>
          {(d: GrokBot["days"][number], i) => (
            <g>
              <title>{`${label(d.day)} ${d.runs}번${d.runs > 0 ? ` (${kinds(d)})` : ""}${d.silent > 0 ? ` · 무응답 ${d.silent}` : ""}`}</title>
              <rect x={i() * 10} y="0" width="10" height="42" fill="transparent" />
              <rect x={i() * 10 + 1} y={41 - bar(d.runs)} width="8" height={bar(d.runs)} fill="var(--border-strong)" />
              <rect class="del" x={i() * 10 + 1} y={41 - bar(d.silent)} width="8" height={bar(d.silent)} />
            </g>
          )}
        </For>
        <line x1="0" x2={days().length * 10} y1="41.5" y2="41.5" />
      </svg>
      <div class="meta ends"><span>{label(days()[0]?.day ?? "")}</span><span>오늘</span></div>
    </figure>
  );
}

/** GitHub's additions/deletions graph for the bookmarks: in goes up in green, out goes down in red, one scale for both. */
function FlowGraph(props: { flow: Flow }) {
  const days = () => [...props.flow.days].reverse();
  const top = () => Math.max(1, ...days().map((d) => d.added));
  const bottom = () => Math.max(1, ...days().map((d) => d.removed));
  const scale = () => 56 / (top() + bottom());
  const zero = () => top() * scale();
  const bar = (n: number) => (n === 0 ? 0 : Math.max(1, n * scale()));
  const today = () => props.flow.days[0];
  const label = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8))}`;
  const known = (d: string) => props.flow.addedSince !== undefined && d >= props.flow.addedSince;
  const tip = (d: Flow["days"][number]) => `${label(d.day)} 들어옴 ${known(d.day) ? d.added : "기록 없음"} · 뺌 ${d.removed}`;
  return (
    <figure class="xb-flow">
      <figcaption class="meta">
        오늘 <b class="add">+{today() && known(today()!.day) ? today()!.added : "?"}</b> <b class="del">−{today()?.removed ?? 0}</b>
        {props.flow.waiting > 0 ? ` · X에서 빼기 대기 ${props.flow.waiting}개` : ""}
      </figcaption>
      <svg viewBox={`0 0 ${days().length * 10} 58`} preserveAspectRatio="none" role="img" aria-label={`최근 ${days().length}일 동안 날마다 들어온 북마크와 뺀 북마크`}>
        <For each={days()}>
          {(d: Flow["days"][number], i) => (
            <g>
              <title>{tip(d)}</title>
              <rect x={i() * 10} y="0" width="10" height="58" fill="transparent" />
              <rect class="add" x={i() * 10 + 1} y={zero() - bar(d.added)} width="8" height={bar(d.added)} />
              <rect class="del" x={i() * 10 + 1} y={zero() + 1} width="8" height={bar(d.removed)} />
            </g>
          )}
        </For>
        <line x1="0" x2={days().length * 10} y1={zero() + 0.5} y2={zero() + 0.5} />
      </svg>
      <div class="meta ends"><span>{label(days()[0]?.day ?? "")}</span><span>오늘</span></div>
    </figure>
  );
}

const day = (d?: string): string => {
  const t = d ? new Date(d) : undefined;
  if (t === undefined || Number.isNaN(t.getTime())) return "";
  return t.getFullYear() === new Date().getFullYear() ? `${t.getMonth() + 1}/${t.getDate()}` : `${String(t.getFullYear()).slice(2)}/${t.getMonth() + 1}/${t.getDate()}`;
};
const nameOf = (b: Bookmark) => b.name || b.author || "?";

type Media = { type: "photo" | "video" | "gif"; url: string; thumb?: string; width?: number; height?: number };
type MediaResult = { media: Media[]; quote?: { author?: string; text?: string; media: Media[] } };

/** Reserves the media's box before its bytes arrive (the API knows the size), so the pane does not jump when it loads. */
const box = (m: Media) => (m.width && m.height ? { "aspect-ratio": `${m.width} / ${m.height}` } : { "aspect-ratio": "16 / 9" });

function MediaGrid(props: { items: Media[] }) {
  return (
    <div class={{ "xb-media": true, many: props.items.length > 1 }}>
      <For each={props.items}>
        {(m: Media) =>
          m.type === "photo" ? (
            <a href={m.url} target="_blank" rel="noreferrer">
              <img src={m.url} alt="" loading="lazy" width={m.width} height={m.height} style={box(m)} />
            </a>
          ) : (
            <video src={m.url} poster={m.thumb} width={m.width} height={m.height} style={box(m)} controls preload="none" playsinline loop={m.type === "gif"} autoplay={m.type === "gif"} muted={m.type === "gif"} />
          )
        }
      </For>
    </div>
  );
}

/** The post's photos and videos (and those of the post it quotes), read when the bookmark is opened: the copy has only t.co links. */
function PostMedia(props: { id: string }) {
  const [got, setGot] = createSignal<MediaResult | undefined>();
  const [failed, setFailed] = createSignal(false);
  void getJson<MediaResult>(`/api/bookmarks/media?id=${encodeURIComponent(props.id)}`).then((r) => {
    setGot(r);
    setFailed(r === undefined);
  });
  return (
    <Show when={got()} keyed fallback={<Show when={failed()} fallback={<div class="xb-media-skel" aria-label="미디어 불러오는 중" />}><p class="meta">사진·영상을 읽지 못했어.</p></Show>}>
      {(r: MediaResult) => (
        <>
          <Show when={r.media.length > 0}>
            <MediaGrid items={r.media} />
          </Show>
          <Show when={r.quote} keyed>
            {(q: NonNullable<MediaResult["quote"]>) => (
              <div class="xb-quote">
                <div class="meta">@{q.author ?? ""} 인용</div>
                <Show when={q.text}>
                  <div class="qt">{q.text}</div>
                </Show>
                <MediaGrid items={q.media} />
              </div>
            )}
          </Show>
        </>
      )}
    </Show>
  );
}

/** One inbox message (src/sources/fastmail.ts InboxMail). */
type Mail = { id: string; threadId: string; from: string; subject: string; preview: string; receivedAt: string; read: boolean };
/** "Name <a@b>" → "Name"; a bare address stays. */
const fromName = (from: string) => from.replace(/\s*<[^>]*>$/, "") || from;

/**
 * Inbox: the X bookmarks and the mail inbox, one tab each, read the same way (list left, item right, the open item rides
 * on every message said on its canvas so the thread can archive or file it without asking which).
 *
 * X 북마크: the bookmarks still on X (not yet triaged into the wiki and news notes), read like a mail inbox: the list on
 * the left (search, sort, more on scroll), the post on the right with its Korean draft over the original. Same data as
 * the Telegram Mini App (relay /xb), read straight from the local copy.
 */
export function BookmarksView() {
  const [rows, setRows] = createSignal<Bookmark[]>([]);
  const [info, setInfo] = createSignal<{ left: number; matched: number } | undefined>();
  const [flow, setFlow] = createSignal<Flow | undefined>();
  const [grokBot, setGrokBot] = createSignal<GrokBot | undefined>();
  const [cur, setCur] = createSignal<Bookmark | undefined>();
  const [query, setQuery] = createSignal("");
  const [sort, setSort] = createSignal(localStorage.getItem("xb-sort") ?? "saved");
  const [busy, setBusy] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  let gen = 0;
  let side: HTMLElement | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const [tab, setTab] = createSignal<"x" | "mail">(localStorage.getItem("inbox-tab") === "mail" ? "mail" : "x");
  const [mails, setMails] = createSignal<Mail[] | "failed" | "none" | undefined>();
  const [curMail, setCurMail] = createSignal<Mail | undefined>();
  const loadMail = async () => {
    setMails(undefined);
    const r = await fetch("/api/inbox/mail").catch(() => undefined);
    if (r?.status === 404) return void setMails("none");
    const body = r?.ok ? ((await r.json().catch(() => undefined)) as { rows?: Mail[] } | undefined) : undefined;
    setMails(body?.rows ?? "failed");
  };
  /** Takes the open item off the next message; what another window put there stays. */
  const detach = () => {
    const on = bookmarkTopic();
    if (on !== undefined && (on.kind === undefined || on.kind === "mail")) setBookmarkTopic(undefined);
  };
  const pick = (t: "x" | "mail") => {
    setTab(t);
    localStorage.setItem("inbox-tab", t);
    detach();
    if (t === "mail" && mails() === undefined) void loadMail();
  };
  const openMail = (m: Mail) => {
    setCurMail(m);
    setBookmarkTopic({ kind: "mail", id: m.id, url: "https://app.fastmail.com/mail/Inbox/", author: fromName(m.from), text: m.subject || "(제목 없음)" });
  };
  const mailList = () => { const m = mails(); return Array.isArray(m) ? m : []; };

  const load = async (reset: boolean) => {
    if (!reset && (busy() || (info() !== undefined && rows().length >= info()!.matched))) return;
    const mine = reset ? ++gen : gen;
    const offset = reset ? 0 : rows().length;
    // Another list starts at its top; left deep down, it would also load page after page to fill up to there.
    if (reset && side !== undefined) side.scrollTop = 0;
    setBusy(true);
    const page = await getJson<Page>(`/api/bookmarks?offset=${offset}&q=${encodeURIComponent(query())}&sort=${encodeURIComponent(sort())}`);
    if (mine !== gen) return;
    setBusy(false);
    setFailed(page === undefined);
    if (page === undefined) return;
    setInfo({ left: page.left, matched: page.matched });
    if (page.flow) setFlow(page.flow);
    if (page.grokBot) setGrokBot(page.grokBot);
    setRows(reset ? page.rows : [...rows(), ...page.rows]);
  };
  /** The copy or the queue changed: new counts and graphs; the list too, unless the user has scrolled past its first page. */
  const renew = async () => {
    if (busy() || info() === undefined) return;
    const mine = gen;
    const page = await getJson<Page>(`/api/bookmarks?offset=0&q=${encodeURIComponent(query())}&sort=${encodeURIComponent(sort())}`);
    if (page === undefined || mine !== gen) return;
    setInfo({ left: page.left, matched: page.matched });
    if (page.flow) setFlow(page.flow);
    if (page.grokBot) setGrokBot(page.grokBot);
    if (rows().length <= 50) setRows(page.rows);
  };
  createEffect(
    () => (tab() === "mail" ? curMail()?.subject ?? (Array.isArray(mails()) ? `메일 ${mailList().length}개` : undefined) : cur()?.ko || cur()?.text || (info() && `정리 안 된 북마크 ${info()!.left}개`)),
    (line) => tellLine("bookmarks", line),
  );
  let unfollow: (() => void) | undefined;
  onCleanup(() => unfollow?.());
  // The first list, and another for each sort picked: an effect, since in the select's handler sort() still reads the one before.
  createEffect(sort, () => void load(true));
  onSettled(() => {
    if (tab() === "mail") void loadMail();
    unfollow = onPage("bookmarks", () => void renew());
  });
  // The open post (and the part dragged over, if any) is the context of the conversation on this canvas: the composer shows it
  // and every message sent while it is open carries its link, id and quote, with nothing to press.
  const urlOf = (b: Bookmark) => b.url || `https://x.com/${b.author ?? "i"}/status/${b.id}`;
  const show = (b: Bookmark, quote?: string) =>
    setBookmarkTopic({ id: b.id, url: urlOf(b), author: b.author, text: b.ko || b.text, ...(quote ? { quote } : {}) });
  onCleanup(detach);
  const readSel = (post: HTMLElement, b: Bookmark) => {
    const s = window.getSelection();
    const text = s?.toString().trim() ?? "";
    const inside = !!s && s.rangeCount > 0 && text !== "" && post.contains(s.getRangeAt(0).commonAncestorContainer);
    show(b, inside ? text.slice(0, 600) : undefined);
  };
  const onScroll = (e: Event) => {
    const el = e.currentTarget as HTMLElement;
    if (el.scrollTop + el.clientHeight > el.scrollHeight - 600) void load(false);
  };

  return (
    <div class="xb">
      <Show when={tab() === "x"} fallback={<MailPane mails={mails()} list={mailList()} cur={curMail()} open={openMail} reload={() => void loadMail()} pick={pick} />}>
      <section class="xb-side" ref={(el: HTMLElement) => { side = el; }} onScroll={onScroll}>
        <header>
          <Tabs tab={tab()} pick={pick} />
          <p class="meta">
            {failed() ? "북마크 사본을 못 읽었어." : info() === undefined ? "불러오는 중..." : query() ? `검색 결과 ${info()!.matched}개 · 남은 북마크 ${info()!.left}개` : `정리 안 된 북마크 ${info()!.left}개`}
          </p>
          <div class="xb-bar">
            <input
              type="search"
              placeholder="작성자·내용 검색"
              aria-label="검색"
              value={query()}
              onInput={(e) => {
                setQuery(e.currentTarget.value.trim());
                clearTimeout(timer);
                timer = setTimeout(() => void load(true), 300);
              }}
            />
            <select
              aria-label="정렬"
              value={sort()}
              onChange={(e) => {
                setSort(e.currentTarget.value);
                localStorage.setItem("xb-sort", e.currentTarget.value);
              }}
            >
              <option value="saved">북마크한 순</option>
              <option value="new">최신 글</option>
              <option value="old">오래된 글</option>
              <option value="author">작성자</option>
            </select>
          </div>
        </header>
        <ul>
          <For each={rows()} keyed={(b: Bookmark) => b.id}>
            {(b) => (
              <li class={{ sel: cur()?.id === b().id }}>
                <button type="button" class="xb-row" onClick={() => { setCur(b()); show(b()); }}>
                  <span class="av">{Array.from(nameOf(b()))[0]?.toUpperCase()}</span>
                  <span class="bd">
                    <span class="top">
                      <span class="nm">{nameOf(b())}</span>
                      <span class="hd">@{b().author ?? ""}</span>
                      <span class="dt">{day(b().date)}</span>
                    </span>
                    <span class="tx">{b().ko || b().text}</span>
                  </span>
                </button>
              </li>
            )}
          </For>
        </ul>
        <p class="meta xb-st">{busy() ? "불러오는 중..." : info() !== undefined && rows().length >= info()!.matched ? (info()!.matched === 0 ? "맞는 북마크가 없어." : "끝이야.") : ""}</p>
      </section>
      <section class="xb-read">
        <Show when={flow()}>{(f) => <FlowGraph flow={f()} />}</Show>
        <Show when={grokBot()}>{(u) => <GrokBotGraph usage={u()} />}</Show>
        <Show when={cur()} keyed fallback={<p class="meta xb-empty">왼쪽에서 북마크를 골라 줘.</p>}>
          {(b: Bookmark) => (
            <article
              onMouseUp={(e) => {
                const el = e.currentTarget;
                setTimeout(() => readSel(el, b), 0);
              }}
            >
              <div class="rh">
                <span class="av">{Array.from(nameOf(b))[0]?.toUpperCase()}</span>
                <div>
                  <div class="rn">{nameOf(b)}</div>
                  <div class="meta">
                    @{b.author ?? ""}
                    {b.date ? ` · ${new Date(b.date).toLocaleString("ko-KR", { dateStyle: "medium", timeStyle: "short" })}` : ""}
                  </div>
                </div>
              </div>
              <div class="rb">{b.ko || b.text}</div>
              <PostMedia id={b.id} />
              <Show when={b.ko}>
                <div class="meta">원문</div>
                <div class="orig">{b.text}</div>
              </Show>
              <div class="xb-acts">
                <a class="go" href={urlOf(b)} target="_blank" rel="noreferrer">
                  X에서 열기
                </a>
              </div>
            </article>
          )}
        </Show>
      </section>
      </Show>
    </div>
  );
}

/** The Inbox's two sources as tabs over the list. */
function Tabs(props: { tab: "x" | "mail"; pick: (t: "x" | "mail") => void }) {
  return (
    <div class="xb-tabs" role="tablist" aria-label="Inbox">
      <button type="button" role="tab" aria-selected={props.tab === "x" ? "true" : "false"} class={{ on: props.tab === "x" }} onClick={() => props.pick("x")}>X 북마크</button>
      <button type="button" role="tab" aria-selected={props.tab === "mail" ? "true" : "false"} class={{ on: props.tab === "mail" }} onClick={() => props.pick("mail")}>메일</button>
    </div>
  );
}

/** The mail tab: the inbox, newest first (unread in bold), and the open message's sender, subject and preview. */
function MailPane(props: { mails: Mail[] | "failed" | "none" | undefined; list: Mail[]; cur: Mail | undefined; open: (m: Mail) => void; reload: () => void; pick: (t: "x" | "mail") => void }) {
  const when = (d: string) => (d ? new Date(d).toLocaleString("ko-KR", { dateStyle: "medium", timeStyle: "short" }) : "");
  return (
    <>
      <section class="xb-side">
        <header>
          <Tabs tab="mail" pick={props.pick} />
          <p class="meta">
            {props.mails === undefined ? "불러오는 중..." : props.mails === "none" ? "메일 연결이 설정돼 있지 않아." : props.mails === "failed" ? "메일함을 못 읽었어." : `받은편지함 ${props.list.length}통 · 안 읽음 ${props.list.filter((m) => !m.read).length}통`}{" "}
            <button type="button" class="link" onClick={() => props.reload()}>새로고침</button>
          </p>
        </header>
        <ul>
          <For each={props.list} keyed={(m: Mail) => m.id}>
            {(m) => (
              <li class={{ sel: props.cur?.id === m().id }}>
                <button type="button" class="xb-row" onClick={() => props.open(m())}>
                  <span class="av">{Array.from(fromName(m().from))[0]?.toUpperCase()}</span>
                  <span class="bd">
                    <span class="top">
                      <span class="nm" style={{ "font-weight": m().read ? "normal" : "bold" }}>{fromName(m().from)}</span>
                      <span class="dt">{day(m().receivedAt)}</span>
                    </span>
                    <span class="tx" style={{ "font-weight": m().read ? "normal" : "bold" }}>{m().subject || "(제목 없음)"}</span>
                    <span class="tx">{m().preview}</span>
                  </span>
                </button>
              </li>
            )}
          </For>
        </ul>
      </section>
      <section class="xb-read">
        <Show when={props.cur} keyed fallback={<p class="meta xb-empty">왼쪽에서 메일을 골라 줘.</p>}>
          {(m: Mail) => (
            <article>
              <div class="rh">
                <span class="av">{Array.from(fromName(m.from))[0]?.toUpperCase()}</span>
                <div>
                  <div class="rn">{m.subject || "(제목 없음)"}</div>
                  <div class="meta">{m.from}{m.receivedAt ? ` · ${when(m.receivedAt)}` : ""}</div>
                </div>
              </div>
              <div class="rb">{m.preview}</div>
              <p class="meta">본문 앞부분만 보여. 아래 입력창에 말하면 이 메일을 두고 읽거나 정리할게.</p>
              <div class="xb-acts">
                <a class="go" href="https://app.fastmail.com/mail/Inbox/" target="_blank" rel="noreferrer">
                  Fastmail 열기
                </a>
              </div>
            </article>
          )}
        </Show>
      </section>
    </>
  );
}
