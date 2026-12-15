import { createSignal, onSettled, Show } from "solid-js";
import { getJson, post } from "./api.ts";

type Commit = { sha: string; subject: string; author: string; at: string };
type Status = {
  main?: string;
  origin?: string;
  good?: string;
  relation?: "same" | "ahead" | "behind" | "diverged";
  ahead: number;
  behind: number;
  mainOnly: Commit[];
  originOnly: Commit[];
  fetchError?: string;
  error?: string;
  safety?: { dropped: number; guard?: { ok: true } | { ok: false; reason: string }; files: number; insertions: number; deletions: number };
};
type Diff = { sha: string; ok: boolean; text: string; truncated: boolean };

const short = (sha?: string) => (sha === undefined ? "—" : sha.slice(0, 8));
const kst = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString("sv-SE", { timeZone: "Asia/Seoul", hour12: false }).slice(0, 16);
};
const lineClass = (l: string) =>
  l.startsWith("diff --git") ? "file" : l.startsWith("@@") ? "hunk" : l.startsWith("+") && !l.startsWith("+++") ? "add" : l.startsWith("-") && !l.startsWith("---") ? "del" : "";
const RELATION: Record<string, string> = { same: "in sync", ahead: "main is ahead", behind: "origin is ahead", diverged: "diverged" };

/**
 * The Status page's Git card: local main against origin main (the server fetches origin first), the commits each side has
 * that the other lacks, a commit's diff on click, and the push buttons; every push answer is shown as git printed it.
 * Loaded on open and on Refresh only, since each load runs a `git fetch`.
 */
/** The last loaded status, shown at once when the Status page is opened again while the fresh fetch runs. */
let lastStatus: Status | undefined;

export function GitCard() {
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
    setStatus(s ?? { ahead: 0, behind: 0, mainOnly: [], originOnly: [], error: "could not load /api/git" });
  };
  onSettled(() => void load());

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
          const tile = (label: string, value: string) => (
            <div class="tile">
              <div class="tile-label">{label}</div>
              <div class="tile-value">{value}</div>
            </div>
          );
          const tone = () => (s().relation === "same" ? "ok" : s().relation === "diverged" ? "bad" : "wait");
          return (
            <>
              <div class="tiles">
                {tile("Local main", short(s().main))}
                {tile("origin/main", short(s().origin))}
                {tile("Supervisor good", short(s().good))}
                <div class="tile">
                  <div class="tile-label">Relation</div>
                  <div class="tile-value">
                    <Show when={s().relation} fallback={<span class="meta">—</span>}>
                      <span class={`pill ${tone()}`}>{RELATION[s().relation ?? ""]}</span> <span class="meta">↑{s().ahead} ↓{s().behind}</span>
                    </Show>
                  </div>
                </div>
              </div>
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
