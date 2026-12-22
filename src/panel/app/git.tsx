import { createEffect, createMemo, createSignal, Show } from "solid-js";
import type { GitCommit as Commit, GitStatus as Status } from "../git.ts";
import { layoutGraph, stackTags, type GraphEdge } from "../git-graph.ts";
import type { StatusPage } from "../panel.ts";
import { getJson, post } from "./api.ts";

type Diff = { sha: string; ok: boolean; text: string; truncated: boolean };

const short = (sha?: string) => (sha === undefined ? "—" : sha.slice(0, 8));
const kst = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString("sv-SE", { timeZone: "Asia/Seoul", hour12: false }).slice(0, 16);
};
const lineClass = (l: string) =>
  l.startsWith("diff --git") ? "file" : l.startsWith("@@") ? "hunk" : l.startsWith("+") && !l.startsWith("+++") ? "add" : l.startsWith("-") && !l.startsWith("---") ? "del" : "";
const RELATION: Record<string, string> = { same: "in sync", ahead: "main is ahead", behind: "origin is ahead", diverged: "diverged" };

/** What the queue's boxes are called, on the graph's tags and in the queue table. */
export const BOX = { inflight: "배포 중", requests: "대기열", pending: "승인 대기" };
type Deployed = { deploy: StatusPage["deploy"]; queue: StatusPage["queue"] };
type Tag = { sha: string; label: string; tone: "" | "ok" | "bad" | "wait" };

/** Every name a commit goes by: git's refs, what the supervisor calls it, and the deploys that wait. */
function tagsOf(s: Status, d: Deployed): Tag[] {
  const last = d.deploy?.lastDeploy;
  const tag = (sha: string | undefined, label: string, tone: Tag["tone"] = ""): Tag[] => (sha === undefined ? [] : [{ sha, label, tone }]);
  return [
    ...tag(s.main, "main"),
    ...tag(s.origin, "origin/main"),
    ...tag(d.deploy?.good, "supervisor good", "ok"),
    // The running version is the good one but for the moments of a deploy or a rollback: named only then.
    ...(d.deploy?.current === d.deploy?.good ? [] : tag(d.deploy?.current, "running", "wait")),
    ...tag(d.deploy?.previousGood, "previous good"),
    ...(last?.result === "failed" ? tag(last.sha, `배포 실패${last.stage === undefined ? "" : `: ${last.stage}`}`, "bad") : []),
    ...d.queue.flatMap((q) => tag(q.sha, BOX[q.box], "wait")),
  ];
}

const COL = 60;
const LANE = 24;
const TAG = 23;
const LANE_COLORS = ["var(--accent)", "#d97706", "#0d9488", "#be185d", "#7c3aed"];
const laneColor = (lane: number) => LANE_COLORS[lane % LANE_COLORS.length] as string;
const tagWidth = (label: string) => Math.ceil([...label].reduce((w, c) => w + (c > "\u1100" ? 11.5 : 6.6), 12));

/** A line from a commit left to its parent: off its own lane at once, along `via`, onto the parent's lane at the end. */
function edgePath(e: GraphEdge, x: (col: number) => number, y: (lane: number) => number): string {
  const x1 = x(e.from);
  const x2 = e.to === undefined ? 0 : x(e.to);
  const curve = (ax: number, ay: number, bx: number, by: number) => `C${(ax + bx) / 2} ${ay} ${(ax + bx) / 2} ${by} ${bx} ${by}`;
  const v = y(e.via);
  if (e.to !== undefined && e.from - e.to === 1 && e.via !== e.fromLane && e.via !== e.toLane) return `M${x1} ${y(e.fromLane)}${curve(x1, y(e.fromLane), x2, y(e.toLane))}`;
  const start = e.via === e.fromLane ? x1 : Math.max(x1 - COL, x2);
  const end = e.to === undefined || e.via === e.toLane ? x2 : x2 + COL;
  return `M${x1} ${y(e.fromLane)}${start === x1 ? "" : curve(x1, y(e.fromLane), start, v)}L${end} ${v}${end === x2 ? "" : curve(end, v, x2, y(e.toLane))}`;
}

/** The commits left to right, oldest to newest, with their tags above; one is always picked, and its line below says what it is. */
function Graph(props: { status: Status; tags: Tag[]; picked?: string; pick: (sha: string) => void }) {
  let box!: HTMLDivElement;
  const layout = createMemo(() => layoutGraph(props.status.graph, props.tags.find((t) => t.label === "supervisor good")?.sha ?? props.status.main));
  const x = (col: number) => col * COL + COL / 2;
  const tags = createMemo(() => {
    const cols = new Map(layout().nodes.map((n) => [n.commit.sha, n]));
    return stackTags(props.tags.flatMap((t) => {
      const node = cols.get(t.sha);
      return node === undefined ? [] : [{ ...t, x: x(node.col), lane: node.lane, width: tagWidth(t.label) }];
    }));
  });
  const levels = createMemo(() => Math.max(0, ...tags().map((t) => t.level + 1)));
  const y = (lane: number) => levels() * TAG + 16 + lane * LANE;
  // Room on the right for the newest commit's tag, wider than its column.
  const width = createMemo(() => Math.max(layout().nodes.length * COL, ...tags().map((t) => t.x + t.width / 2 + 2)));
  const waiting = createMemo(() => new Set(props.tags.filter((t) => t.tone === "wait").map((t) => t.sha)));
  const away = createMemo(() => props.tags.filter((t) => !props.status.graph.some((c) => c.sha === t.sha)));
  // The newest commits are on the right: start there, and go there again when a new one comes.
  createEffect(() => props.status.graph[0]?.sha, () => { box.scrollLeft = box.scrollWidth; });
  return (
    <>
      <Show when={away().length > 0}>
        <p class="meta">← 그래프보다 오래된 커밋: {away().map((t) => `${t.label} ${short(t.sha)}`).join(", ")}</p>
      </Show>
      <div class="gg" ref={box}>
        <div class="gg-in" style={{ width: `${width()}px`, height: `${y(layout().lanes) + 8}px` }}>
          {layout().nodes.map((n) => (
            <button type="button" class="gg-c" style={{ left: `${n.col * COL}px`, width: `${COL}px` }} aria-pressed={props.picked === n.commit.sha ? "true" : "false"} aria-label={`${short(n.commit.sha)} ${n.commit.subject}`} title={n.commit.subject} onClick={() => props.pick(n.commit.sha)}>
              {n.commit.sha.slice(0, 7)}
            </button>
          ))}
          <svg width={width()} height={y(layout().lanes)} aria-hidden="true">
            {tags().map((t) => <line x1={t.x} x2={t.x} y1={(levels() - t.level) * TAG - 4} y2={y(t.lane)} stroke="var(--border-strong)" />)}
            {layout().edges.map((e) => <path d={edgePath(e, x, y)} fill="none" stroke={laneColor(e.via)} stroke-width="2" stroke-dasharray={e.to === undefined ? "3 4" : undefined} />)}
            {layout().nodes.map((n) => <circle cx={x(n.col)} cy={y(n.lane)} r={n.commit.parents.length > 1 ? 4 : 5.5} fill={waiting().has(n.commit.sha) ? "var(--surface)" : laneColor(n.lane)} stroke={laneColor(n.lane)} stroke-width="2" />)}
          </svg>
          {tags().map((t) => <span class={`gg-tag ${t.tone}`} style={{ left: `${t.x}px`, top: `${(levels() - t.level - 1) * TAG}px`, width: `${t.width}px` }}>{t.label}</span>)}
        </div>
      </div>
    </>
  );
}

/** The last loaded status, shown at once when the Status page is opened again while the fresh fetch runs. */
let lastStatus: Status | undefined;

/**
 * The graph half of the Status page's Deploy card: the recent commits with git's and the supervisor's tags, a picked
 * commit's diff, and the push buttons; every push answer is shown as git printed it. Loaded on open, on Refresh and when a
 * deploy moves a tag, never on a timer: each load runs a `git fetch`.
 */
export function GitCard(props: Deployed) {
  const [status, setStatusSignal] = createSignal<Status | undefined>(lastStatus);
  const setStatus = (s: Status) => {
    lastStatus = s;
    setStatusSignal(s);
  };
  const [loading, setLoading] = createSignal(false);
  const [diff, setDiff] = createSignal<Diff | undefined>();
  const [output, setOutput] = createSignal<{ ok: boolean; text: string } | undefined>();
  const [busy, setBusy] = createSignal(false);

  const load = async () => {
    setLoading(true);
    const s = await getJson<Status>("/api/git");
    setLoading(false);
    setStatus(s ?? { ahead: 0, behind: 0, mainOnly: [], originOnly: [], graph: [], error: "could not load /api/git" });
  };
  // Runs on open too.
  createEffect(() => JSON.stringify([props.deploy, props.queue.map((q) => [q.sha, q.box])]), () => void load());
  const tags = createMemo(() => { const s = status(); return s === undefined ? [] : tagsOf(s, props); });
  const [chosen, setChosen] = createSignal<string | undefined>();
  const picked = createMemo(() => {
    const graph = status()?.graph ?? [];
    return graph.find((c) => c.sha === chosen()) ?? graph.find((c) => c.sha === props.deploy?.good) ?? graph[0];
  });

  const open = async (sha: string) => {
    if (diff()?.sha === sha) return setDiff(undefined);
    setDiff({ sha, ok: true, text: "Loading…", truncated: false });
    const d = await getJson<Omit<Diff, "sha">>(`/api/git/show?sha=${encodeURIComponent(sha)}`);
    setDiff({ sha, ...(d ?? { ok: false, text: "could not load the diff", truncated: false }) });
  };

  const push = async (force: boolean) => {
    const s = status();
    if (!s?.main || !s.origin) return;
    if (force && !confirm(`Force-push local main ${short(s.main)} to origin main, replacing origin ${short(s.origin)}?\n\norigin's ${s.behind} commit(s) not in main will be dropped from origin main. The push is refused if origin has moved from ${short(s.origin)} since this page loaded.`)) return;
    setBusy(true);
    setOutput(undefined);
    const res = await post("/api/git/push", force ? { force: true, lease: s.origin, main: s.main } : { main: s.main }).catch((e: unknown) => e);
    const r = res instanceof Response ? (res.ok ? ((await res.json()) as { ok: boolean; output: string }) : { ok: false, output: await res.text() }) : { ok: false, output: String(res) };
    setOutput({ ok: r.ok, text: r.output });
    setBusy(false);
    void load();
  };

  const table = (title: string, rows: Commit[], total: number) => (
    <>
      <h3>
        {title} ({total}
        {total > rows.length ? `, newest ${rows.length} shown` : ""})
      </h3>
      <div class="scroll-x">
        <table class="git-commits">
          <thead>
            <tr>
              <th>SHA</th>
              <th>Subject</th>
              <th>Author</th>
              <th>Time (KST)</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((c) => (
              <tr class={{ on: diff()?.sha === c.sha }}>
                <td>
                  <button type="button" class="sha" title="Show the diff" onClick={() => void open(c.sha)}>
                    {c.sha.slice(0, 8)}
                  </button>
                </td>
                <td>{c.subject}</td>
                <td>{c.author}</td>
                <td>{kst(c.at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );

  return (
    <div class="git-card">
      <Show when={status()} fallback={<p class="meta">Fetching origin…</p>}>
        {(() => {
          const s = () => status() as Status;
          const tone = () => (s().relation === "same" ? "ok" : s().relation === "diverged" ? "bad" : "wait");
          return (
            <>
              <Show when={s().graph.length > 0}>
                <Graph status={s()} tags={tags()} picked={picked()?.sha} pick={setChosen} />
              </Show>
              <Show when={picked()}>
                {(c) => (
                  <div class="gg-info">
                    <code title={c().sha}>{short(c().sha)}</code> <b>{c().subject}</b> <span class="meta">{c().author} · {kst(c().at)}</span>
                    <button type="button" onClick={() => void open(c().sha)}>{diff()?.sha === c().sha ? "Hide diff" : "Diff"}</button>
                  </div>
                )}
              </Show>
              <Show when={s().error}>
                <p class="meta">{s().error}</p>
              </Show>
              <Show when={s().fetchError}>
                <details>
                  <summary>git fetch origin failed; origin/main is as last fetched</summary>
                  <pre>{s().fetchError}</pre>
                </details>
              </Show>
              <div class="git-actions">
                <Show when={s().relation}>
                  <span class={`pill ${tone()}`}>{RELATION[s().relation ?? ""]}{s().relation === "same" ? "" : ` ↑${s().ahead} ↓${s().behind}`}</span>
                </Show>
                <button type="button" disabled={loading() || busy()} onClick={() => void load()}>
                  {loading() ? "Fetching…" : "Refresh"}
                </button>
                <Show when={s().relation === "ahead"}>
                  <button type="button" disabled={busy() || loading()} onClick={() => void push(false)}>
                    {busy() ? "Pushing…" : `Push ${short(s().main)} to origin main`}
                  </button>
                </Show>
                <Show when={s().relation === "diverged" || s().relation === "behind"}>
                  <button type="button" disabled={busy() || loading()} onClick={() => void push(true)}>
                    {busy() ? "Pushing…" : `Force push ${short(s().main)} over ${short(s().origin)}`}
                  </button>
                  <span class="meta">origin main is not an ancestor of main: a plain push would be refused.</span>
                </Show>
                <Show when={s().relation === "same"}>
                  <span class="meta">Nothing to push.</span>
                </Show>
              </div>
              <Show when={output()}>
                <pre class={{ "git-out": true, bad: output()?.ok === false }}>{output()?.text}</pre>
              </Show>
              <Show when={s().safety}>
                {(() => {
                  const safety = () => s().safety as NonNullable<Status["safety"]>;
                  const guard = () => safety().guard;
                  const blocked = () => guard()?.ok === false;
                  const verdict = () => (blocked() ? ["bad", "Not safe: the push would be refused"] : safety().dropped > 0 ? ["wait", "Safe to push, but origin loses commits"] : guard() === undefined ? ["wait", "Not checked"] : ["ok", "Safe to push"]);
                  const reason = () => { const g = guard(); return g !== undefined && !g.ok ? g.reason : ""; };
                  return (
                    <div class="git-safety">
                      <p>
                        <span class={`pill ${verdict()[0]}`}>{verdict()[1]}</span>
                      </p>
                      <ul>
                        <li>
                          {guard() === undefined ? "· Private data and large files: not checked" : blocked() ? "✗ Private data or large files found" : "✓ No private data, secrets, node_modules or large files"}
                          <Show when={blocked()}>
                            <pre class="git-out bad">{reason()}</pre>
                          </Show>
                        </li>
                        <li>{safety().dropped > 0 ? `⚠ Force push: origin loses ${safety().dropped} commit(s) not in main` : "✓ Fast-forward: origin loses nothing"}</li>
                        <li>
                          · Origin main would change by {safety().files} file(s) +{safety().insertions} −{safety().deletions}
                        </li>
                      </ul>
                    </div>
                  );
                })()}
              </Show>
              <Show when={s().ahead > 0 || s().behind > 0}>
                <details>
                  <summary>
                    Commits (↑{s().ahead} ↓{s().behind})
                  </summary>
                  <Show when={s().ahead > 0}>{table("In main, not in origin", s().mainOnly, s().ahead)}</Show>
                  <Show when={s().behind > 0}>{table("In origin, not in main", s().originOnly, s().behind)}</Show>
                </details>
              </Show>
              <Show when={diff()}>
                <h3>
                  Diff of {diff()?.sha.slice(0, 8)} <button type="button" onClick={() => setDiff(undefined)}>close</button>
                </h3>
                <Show when={diff()?.truncated}>
                  <p class="meta">Cut at 256 KB; the rest of this commit's diff is not shown.</p>
                </Show>
                <div class="diff">
                  {(diff()?.text ?? "").split("\n").map((l) => (
                    <div class={lineClass(l)}>{l === "" ? " " : l}</div>
                  ))}
                </div>
              </Show>
            </>
          );
        })()}
      </Show>
    </div>
  );
}
