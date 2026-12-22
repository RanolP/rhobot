import { createMemo, createSignal, For, Match, onSettled, Show, Switch } from "solid-js";
import type { SettingsPage, StatusPage } from "../panel.ts";
import { ago, kst } from "../time.ts";
import { issueParts, markdown, type WhatsNewIssue } from "../whats-new.ts";
import { getJson, live, onPage, post, refresh } from "./api.ts";
import { GitCard } from "./git.tsx";
import { Fold } from "./messages.tsx";
import { Schedules } from "./schedules.tsx";

/** Each page's last data, so coming back draws it at once while the fresh read runs. */
const cache = new Map<string, { json: string; data: unknown }>();

/** A page's data, read now, when the server says it changed and on refresh(); an unchanged read touches nothing. now moves by the minute, for relative times. */
function usePage<T>(name: string, url: string) {
  const [box, setBox] = createSignal<{ data: T } | undefined>(cache.has(url) ? { data: cache.get(url)?.data as T } : undefined);
  const [failed, setFailed] = createSignal(false);
  const minute = () => Math.floor(Date.now() / 60_000) * 60_000;
  const [now, setNow] = createSignal(minute());
  onSettled(() => {
    let gone = false;
    // Only the clock: it moves the relative times and asks the server nothing.
    const clock = setInterval(() => setNow(minute()), 60_000);
    const stop = live(async () => {
      const data = await getJson<T>(url);
      if (gone) return;
      setNow(minute());
      setFailed(data === undefined);
      if (data === undefined) return;
      const json = JSON.stringify(data);
      if (cache.get(url)?.json === json) return;
      cache.set(url, { json, data });
      setBox({ data });
    }, (run) => onPage(name, run));
    return () => {
      gone = true;
      clearInterval(clock);
      stop();
    };
  });
  return { data: () => box()?.data, failed, now };
}

/** Runs an action: what went wrong is said in a toast, and every view reads again. Whether it went through comes back. */
async function act(request: Promise<Response>): Promise<boolean> {
  const why = await request.then(async (r) => (r.ok ? undefined : await r.text()), (e: unknown) => String(e));
  if (why !== undefined) toast(why);
  refresh();
  return why === undefined;
}

/** A button that waits for its own request. */
function Act(props: { label: string; disabled?: boolean; run: () => Promise<Response> }) {
  const [busy, setBusy] = createSignal(false);
  return (
    <button type="button" disabled={busy() || props.disabled === true} onClick={() => { setBusy(true); void act(props.run()).then(() => setBusy(false)); }}>
      {props.label}
    </button>
  );
}

function Table<T>(props: { head: string[]; rows: readonly T[]; empty: string; children: (row: () => T) => unknown }) {
  return (
    <Show when={props.rows.length > 0} fallback={<p class="empty">{props.empty}</p>}>
      <div class="scroll-x">
        <table>
          <thead><tr><For each={props.head}>{(h) => <th>{h}</th>}</For></tr></thead>
          <tbody><For each={props.rows} keyed={false}>{(r) => <tr>{props.children(r as () => T) as never}</tr>}</For></tbody>
        </table>
      </div>
    </Show>
  );
}

const Sha = (props: { sha?: string }) => <Show when={props.sha}>{(s) => <code title={s()}>{s().slice(0, 8)}</code>}</Show>;

const BOX = { inflight: "배포 중", requests: "대기열", pending: "승인 대기" };

/** The running versions and what waits to deploy. A layer waiting for approval gets its buttons here too: its request may be gone with its thread. */
function Deploy(props: { deploy: StatusPage["deploy"]; queue: StatusPage["queue"] }) {
  // The answer shows at once and stays until the queue drops the layer; a refused one gives the buttons back.
  let answers: Record<string, string> = {};
  const [answered, setAnswered] = createSignal(answers);
  const mark = (id: string, text: string | undefined) => {
    const { [id]: _old, ...rest } = answers;
    setAnswered((answers = text === undefined ? rest : { ...rest, [id]: text }));
  };
  const decide = async (id: string, approve: boolean) => {
    mark(id, approve ? "Deploying…" : "Discarded");
    if (!(await act(post("/api/deploy/decide", { id, approve })))) mark(id, undefined);
  };
  const last = () => props.deploy?.lastDeploy;
  return (
    <section class="panel-card">
      <h2>Deploy</h2>
      <Show when={props.deploy} fallback={<p>Not running under the supervisor.</p>}>
        {(d) => (
          <>
            <div class="tiles">
              <div class="tile"><div class="tile-label">Current</div><Sha sha={d().current} /></div>
              <div class="tile"><div class="tile-label">Good</div><Sha sha={d().good} /></div>
              <div class="tile"><div class="tile-label">Previous good</div><Sha sha={d().previousGood} /></div>
              <div class="tile">
                <div class="tile-label">Last deploy</div>
                <Show when={last()} fallback={<span class="meta">—</span>}>
                  {(l) => (
                    <>
                      <span class={`pill ${l().result === "ok" ? "ok" : "bad"}`}>{l().result}</span> <Sha sha={l().sha} />
                      <Show when={l().stage}><span class="meta"> ({l().stage})</span></Show>
                      <div class="meta">{kst(l().at)}</div>
                    </>
                  )}
                </Show>
              </div>
            </div>
            <h3>Queue</h3>
            <Table head={["State", "Thread", "SHA", "Reason", "Since (KST)", ""]} rows={props.queue} empty="Nothing is waiting to deploy.">
              {(q) => (
                <>
                  <td>{BOX[q().box]}</td>
                  <td><Show when={q().threadId} fallback={<span class="meta">manual</span>}>{(t) => <a href={`/threads/${encodeURIComponent(t())}`}>{t()}</a>}</Show></td>
                  <td><Sha sha={q().sha} /></td>
                  <td>{q().reason}</td>
                  <td>{kst(q().since)}</td>
                  <td>
                    <Show when={q().box === "pending"}>
                      <Show when={answered()[q().id] === undefined} fallback={<span class="meta">{answered()[q().id]}</span>}>
                        <button type="button" onClick={() => void decide(q().id, true)}>deploy</button> <button type="button" onClick={() => void decide(q().id, false)}>discard</button>
                      </Show>
                    </Show>
                  </td>
                </>
              )}
            </Table>
          </>
        )}
      </Show>
    </section>
  );
}

type Parked = StatusPage["inbox"][number];

function ParkedItem(props: { item: Parked; threads: StatusPage["threads"]; settle: (url: string, body: Record<string, unknown>) => void }) {
  let to!: HTMLSelectElement;
  return (
    <div class="item">
      <div><b>{props.item.type}</b> from {props.item.source} at {kst(props.item.receivedAt)} <code>{props.item.brief}</code></div>
      <Fold class="raw" head="JSON"><pre>{props.item.json}</pre></Fold>
      <label>
        Open thread{" "}
        <select ref={to}>
          <For each={props.threads} keyed={(t: { id: string }) => t.id}>{(t) => <option value={t().id}>{t().title ?? t().id} ({t().interface})</option>}</For>
        </select>
      </label>{" "}
      <button type="button" disabled={props.threads.length === 0} onClick={() => props.settle("/api/inbox/send", { threadId: to.value })}>Send to thread</button>{" "}
      <button type="button" onClick={() => props.settle("/api/inbox/send", { newThread: true })}>Send to new thread</button>{" "}
      <button type="button" onClick={() => props.settle("/api/inbox/drop", {})}>Drop</button>
    </div>
  );
}

function Inbox(props: { inbox: Parked[]; threads: StatusPage["threads"] }) {
  // An item leaves on the click; a refused one comes back.
  let left: ReadonlySet<string> = new Set();
  const [hidden, setHidden] = createSignal(left);
  const settle = async (id: string, url: string, body: Record<string, unknown>) => {
    setHidden((left = new Set([...left, id])));
    if (!(await act(post(url, { id, ...body })))) setHidden((left = new Set([...left].filter((x) => x !== id))));
  };
  const items = createMemo(() => props.inbox.filter((p) => !hidden().has(p.id)));
  return (
    <section class="panel-card">
      <h2>Unspecified inbox</h2>
      <Show when={items().length > 0} fallback={<p class="empty">Nothing is waiting.</p>}>
        <p><button type="button" onClick={() => { for (const p of items()) void settle(p.id, "/api/inbox/drop", {}); }}>모두 버리기</button></p>
        <For each={items()} keyed={(p: Parked) => p.id}>
          {(p) => <ParkedItem item={p()} threads={props.threads} settle={(url, body) => void settle(p().id, url, body)} />}
        </For>
      </Show>
    </section>
  );
}

const Status = (props: { data: StatusPage; now: number }) => (
  <>
    <Inbox inbox={props.data.inbox} threads={props.data.threads} />
    <Deploy deploy={props.data.deploy} queue={props.data.queue} />
    <Show when={props.data.git}><section class="panel-card"><h2>Git</h2><GitCard /></section></Show>
    <Schedules list={props.data.schedules} now={props.now} />
  </>
);

type Jira = SettingsPage["jira"];

function JiraLogin(props: { jira: Jira }) {
  let site!: HTMLSelectElement;
  const who = () => {
    const a = props.jira.account;
    return [a?.name, a?.email === undefined ? undefined : a.name === undefined ? a.email : `(${a.email})`].filter(Boolean).join(" ");
  };
  const credentials = () => {
    const j = props.jira;
    if (j.state === "not-logged-in") return "No credentials.";
    if (j.state !== "ok") return `Refresh failing: ${j.error}`;
    return who() === "" ? "Credentials present." : `Logged in as ${who()}${j.account?.site ? ` on ${j.account.site}` : ""}.`;
  };
  const as = <S extends Jira["login"]["state"]>(state: S) => (props.jira.login.state === state ? (props.jira.login as Extract<Jira["login"], { state: S }>) : undefined);
  const waiting = () => as("waiting-for-browser") !== undefined || as("choose-site") !== undefined;
  return (
    <section class="panel-card">
      <h2>Jira login</h2>
      <p>{credentials()}</p>
      <Show when={as("waiting-for-browser")}>
        {(l) => <p>Waiting for the browser.<Show when={l().url}>{(u) => <> If it did not open, <a href={u()} target="_blank" rel="noreferrer">open the authorize page</a>.</>}</Show></p>}
      </Show>
      <Show when={as("choose-site")}>
        {(l) => (
          <p>
            <label>Site <select ref={site}><For each={l().sites} keyed={(x: { id: string }) => x.id}>{(x) => <option value={x().id}>{x().url}</option>}</For></select></label>{" "}
            <Act label="Choose" run={() => post("/api/jira/site", { siteId: site.value })} />
          </p>
        )}
      </Show>
      <Show when={as("ok")}>{(l) => <p>Logged in to {l().site}.</p>}</Show>
      <Show when={as("failed")}>{(l) => <p>Login failed: {l().error}</p>}</Show>
      <p><Act label={props.jira.state === "not-logged-in" ? "Log in" : "Log in again"} disabled={waiting()} run={() => post("/api/jira/login", { force: props.jira.state !== "not-logged-in" })} /></p>
    </section>
  );
}

function GeminiLogin(props: { login: NonNullable<SettingsPage["geminiApp"]> }) {
  let terms!: HTMLInputElement;
  let redirect!: HTMLInputElement;
  const g = () => props.login;
  const text = () => (g().state === "logged-out" ? "Not signed in." : g().state === "waiting" ? "Waiting for the Google sign-in." : g().state === "logged-in" ? (g().account === undefined ? "Signed in." : `Signed in as ${g().account}.`) : g().state === "failed" ? `Sign-in failed: ${g().error ?? "unknown error"}` : g().state);
  return (
    <section class="panel-card">
      <h2>Gemini App login</h2>
      <p>{text()}<Show when={g().at}>{(at) => <span class="meta"> ({kst(at())})</span>}</Show></p>
      <Show when={g().state === "waiting" ? g().url : undefined}>
        {(url) => (
          <>
            <p><a href={url()} target="_blank" rel="noopener">Open the Google sign-in</a></p>
            <p class="meta">Signing in on another device? Its browser ends on a page that does not load: paste that address here.</p>
            <p><input ref={redirect} placeholder="http://localhost:…/?state=…&code=…" size="48" /> <Act label="Finish" run={() => post("/api/gemini-app/complete", { url: redirect.value })} /></p>
          </>
        )}
      </Show>
      <p>
        <label><input ref={terms} type="checkbox" /> also accept the native Gemini terms</label>{" "}
        <Act label={g().state === "logged-in" ? "Sign in again" : "Sign in"} run={() => post("/api/gemini-app/login", { acceptTerms: terms.checked })} />
      </p>
    </section>
  );
}

type Source = SettingsPage["sources"][number];

/** A watched URL as a short label: host without www, then the path (a feed's tail like /rss.xml is kept, it tells feed from page). */
function watchLabel(url: string): string {
  try {
    const u = new URL(url);
    const path = (u.pathname + u.search).replace(/\/$/, "");
    return u.hostname.replace(/^www\./, "") + (path.length > 40 ? `${path.slice(0, 39)}…` : path);
  } catch {
    return url;
  }
}

/** Watched feeds and pages: a heading per category (unlabelled last), a line per source, failing ones first and marked. */
function WatchList(props: { list: Source[] }) {
  const name = (x: Source) => x.title ?? watchLabel(x.target);
  const groups = createMemo(() => {
    const by = new Map<string, Source[]>();
    for (const x of props.list) by.set(x.group ?? "", [...(by.get(x.group ?? "") ?? []), x]);
    return [...by].sort(([a], [b]) => Number(a === "") - Number(b === "") || a.localeCompare(b))
      .map(([group, rows]) => ({ group, rows: rows.sort((a, b) => Number(b.lastError !== undefined) - Number(a.lastError !== undefined) || name(a).localeCompare(name(b))) }));
  });
  return (
    <section class="panel-card">
      <h2>Watch ({props.list.length})</h2>
      <For each={groups()} keyed={(g: { group: string }) => g.group} fallback={<p class="empty">No watched sources.</p>}>
        {(g) => (
          <>
            <h3 class="watch-group">{g().group || "기타"} <span class="meta">{g().rows.length}</span></h3>
            <ul class="watch-list">
              <For each={g().rows} keyed={(x: Source) => x.target}>
                {(x) => (
                  <li class={x().lastError === undefined ? "" : "err"}>
                    <a href={x().target} target="_blank" rel="noreferrer" title={[x().target, `last poll when page was read: ${kst(x().lastPollAt)}`, x().lastError].filter(Boolean).join("\n")}>
                      {name(x())}<Show when={x().title}><span class="meta"> {watchLabel(x().target)}</span></Show>
                    </a>
                  </li>
                )}
              </For>
            </ul>
          </>
        )}
      </For>
    </section>
  );
}

function Settings(props: { data: SettingsPage }) {
  const login = () => props.data.mcpLogin;
  const progress = (server: string) => {
    const l = login();
    return l.state === "idle" || l.server !== server ? "" : l.state === "failed" ? `login failed: ${l.error}` : l.state === "ok" ? "logged in" : "waiting for the browser login";
  };
  return (
    <>
      <section class="panel-card">
        <h2>MCP servers</h2>
        <Table head={["Server", "State", "Last error", "Login"]} rows={props.data.mcp} empty="None.">
          {(m) => (
            <>
              <td>{m().name}</td>
              <td>{m().state}</td>
              <td>{m().lastError ?? ""}</td>
              <td>
                <Show when={m().auth}>
                  {(auth) => <>{auth()} <Act label={auth() === "ok" ? "Log in again" : "Log in"} disabled={login().state === "waiting-for-browser"} run={() => post("/api/mcp/login", { server: m().name })} /> {progress(m().name)}</>}
                </Show>
              </td>
            </>
          )}
        </Table>
      </section>
      <section class="panel-card">
        <h2>Sources</h2>
        {/* The stream leaves poll times out of the page's stamp, so they stand as of the last read: the heading says so. */}
        <Table head={["Source", "Target", "Last poll when page was read (KST)", "Last error"]} rows={props.data.sources.filter((x) => x.source !== "Watch")} empty="None.">
          {(x) => <><td>{x().source}</td><td>{x().target}</td><td>{kst(x().lastPollAt)}</td><td>{x().lastError ?? ""}</td></>}
        </Table>
      </section>
      <WatchList list={props.data.sources.filter((x) => x.source === "Watch")} />
      <JiraLogin jira={props.data.jira} />
      <Show when={props.data.geminiApp}>{(g) => <GeminiLogin login={g()} />}</Show>
    </>
  );
}

const Journal = (props: { records: string[] }) => (
  <section class="panel-card">
    <h2>Journal, last 100</h2>
    <Table head={["Record"]} rows={props.records} empty="None.">{(r) => <td>{r()}</td>}</Table>
  </section>
);

/** What's New: the newest issue open, older ones folded under their titles. */
function News(props: { issues: WhatsNewIssue[] }) {
  const issues = createMemo(() => props.issues.map((x) => ({ path: x.path, title: x.path.replace(/^.*\/|\.md$/g, ""), ...issueParts(x.text) })));
  type Issue = { path: string; title: string; description?: string; body: string };
  const Body = (p: { issue: Issue }) => <div class="news-body" innerHTML={markdown(p.issue.body)} />;
  return (
    <For each={issues()} keyed={(x: Issue) => x.path} fallback={<section class="panel-card"><p class="meta">아직 발행된 호가 없어.</p></section>}>
      {(x, i) => (
        <Show
          when={i() === 0}
          fallback={<Fold class="panel-card news" head={<><b>{x().title}</b> <span class="meta">{x().description ?? ""}</span></>}><Body issue={x()} /></Fold>}
        >
          <section class="panel-card news">
            <h2>{x().title}</h2>
            <Show when={x().description}>{(d) => <p class="meta">{d()}</p>}</Show>
            <Body issue={x()} />
          </section>
        </Show>
      )}
    </For>
  );
}

type Outside = { id: string; title: string; status?: string; updated?: string };

/** The Amp threads or Claude cloud sessions, newest first; each opens its conversation here. */
const OutsideList = (props: { base: "amp" | "cc"; data: { threads: Outside[]; error?: string } }) => (
  <>
    <Show when={props.data.error}>{(e) => <p class="meta">⚠️ {e()}</p>}</Show>
    <ul class="tree amp-threads">
      <For each={props.data.threads} keyed={(t: Outside) => t.id} fallback={<Show when={!props.data.error}><p class="meta">{props.base === "amp" ? "Amp 스레드가 없어." : "rhobot이 띄운 Claude 클라우드 세션이 아직 없어."}</p></Show>}>
        {(t) => <li><a href={`/${props.base}/${encodeURIComponent(t().id)}`}><span class="tt">{t().title}</span></a> <span class="meta">{[t().status, ago(t().updated)].filter(Boolean).join(" · ")}</span></li>}
      </For>
    </ul>
  </>
);

/** By name, which the stream follows too (PAGE_NAME in panel.ts). */
const PAGES: Record<string, { title: string; url: string }> = {
  status: { title: "Status", url: "/api/page/status" },
  settings: { title: "Settings", url: "/api/page/settings" },
  journal: { title: "Journal", url: "/api/page/journal" },
  news: { title: "What's New", url: "/api/page/news" },
  amp: { title: "Amp", url: "/api/amp/threads" },
  cc: { title: "Claude 세션", url: "/api/cc/sessions" },
};

/** Status, Settings, Journal, What's New and the lists of outside conversations: the server sends data, this draws it. */
export function InfoView(props: { page: string }) {
  // The page is fixed for a mount: another one mounts its own view.
  const name = props.page;
  const page = PAGES[name] as { title: string; url: string };
  const { data, failed, now } = usePage<unknown>(name, page.url);
  onSettled(() => {
    delete document.body.dataset.thread;
    document.title = `${page.title} · rhobot`;
  });
  const as = <T,>(of: string) => (name === of ? (data() as T | undefined) : undefined);
  return (
    <div class="chat">
      <header><h1>{page.title}</h1></header>
      <main id="content">
        <Switch fallback={<Show when={failed()} fallback={<div class="skeleton" aria-label="읽는 중"><i /><i /><i /></div>}><p class="meta">지금은 읽지 못했어. 다시 해 보는 중이야.</p></Show>}>
          <Match when={as<StatusPage>("status")}>{(d) => <Status data={d()} now={now()} />}</Match>
          <Match when={as<SettingsPage>("settings")}>{(d) => <Settings data={d()} />}</Match>
          <Match when={as<{ records: string[] }>("journal")}>{(d) => <Journal records={d().records} />}</Match>
          <Match when={as<{ issues: WhatsNewIssue[] }>("news")}>{(d) => <News issues={d().issues} />}</Match>
          <Match when={as<{ threads: Outside[]; error?: string }>("amp")}>{(d) => <OutsideList base="amp" data={d()} />}</Match>
          <Match when={as<{ threads: Outside[] }>("cc")}>{(d) => <OutsideList base="cc" data={d()} />}</Match>
        </Switch>
      </main>
    </div>
  );
}
