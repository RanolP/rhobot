import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { getJson, live, on, post } from "./api.ts";
import { ThreadView } from "./thread.tsx";

type Row = { kind: "item" | "subgroup"; id: string; entity: string; depth: number; text: string; big3: boolean; deferred: boolean; done: boolean; url: string | null; count?: number; meta?: Record<string, unknown> };
type BoardNode = { key: string; name: string; header: string; stats: string; rows: Row[] };
type Data = { board: { date: string; empty: boolean; nodes: BoardNode[] }; panes: { today: { date: string; text: string }; last: { date: string; text: string } }; thread: string | null };

const HELP: [string, string][] = [
  ["j / k", "아래 / 위"],
  ["space", "선택 토글 (esc: 선택 해제)"],
  ["b", "big3 토글"],
  ["d", "오늘 보류 토글"],
  ["c", "오늘 완료 토글"],
  ["x", "제거"],
  ["g / G", "하위그룹 묶기 / 풀기"],
  ["[ / ]", "한 칸 위 / 아래로"],
  ["r", "제목 바꾸기"],
  ["s", "작업 상태"],
  ["a", "항목 추가"],
  ["l", "이슈 키 붙이기 (비우면 해제)"],
  ["R", "Jira·PR 새로 모으기"],
  ["enter", "Jira·PR 열기"],
];

/**
 * 스크럼: today's board, driven by keyboard like the earlier local board. rhobot collects; the user picks focus,
 * defers, finishes and groups here. Keys act only while the board has focus, so typing elsewhere never fires them.
 * Each key goes straight to the store (/api/scrum/cmd); the stream's scrum stamp brings the new board back.
 */
export function ScrumView() {
  const [data, setData] = createSignal<Data | undefined>();
  const [cur, setCur] = createSignal(0);
  const [sel, setSel] = createSignal<Set<string>>(new Set());
  const [msg, setMsg] = createSignal("");
  const [help, setHelp] = createSignal(false);
  onSettled(() =>
    live(
      async () => {
        const d = await getJson<Data>("/api/scrum");
        if (d) setData(d);
      },
      (run) => on("scrum", run),
    ),
  );
  const rows = createMemo(() => (data()?.board.nodes ?? []).flatMap((n) => n.rows));
  const row = () => rows()[Math.min(cur(), rows().length - 1)];
  const targets = () => (sel().size ? [...sel()] : row() ? [row()!.id] : []);
  const send = async (cmd: string, args: string[]) => {
    const res = await post("/api/scrum/cmd", { cmd, args });
    const body = (await res.json().catch(() => ({ msg: res.statusText }))) as { msg?: string };
    setMsg(body.msg ?? "");
    setSel(new Set<string>());
  };
  const confirmRun = (what: string, ids: string[], run: () => void) => {
    const names = ids.map((id) => rows().find((r) => r.id === id)?.text ?? id);
    if (ids.length && confirm(`${what}:\n${names.map((n) => `· ${n}`).join("\n")}`)) run();
  };
  const ask = (q: string, f: (v: string) => void) => {
    const v = prompt(q);
    if (v !== null) f(v.trim());
  };
  const key = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key;
    const r = row();
    const n = rows().length;
    const handled = () => e.preventDefault();
    if (k === "j" || k === "ArrowDown") (handled(), setCur(Math.min(cur() + 1, n - 1)));
    else if (k === "k" || k === "ArrowUp") (handled(), setCur(Math.max(cur() - 1, 0)));
    else if (k === " ") {
      handled();
      if (r) setSel((s) => { const x = new Set(s); x.has(r.id) ? x.delete(r.id) : x.add(r.id); return x; });
    } else if (k === "Escape") (setSel(new Set<string>()), setHelp(false));
    else if (k === "?") setHelp(!help());
    else if (k === "b") {
      // big3 replaces the whole set, so a toggle is the symmetric difference with the current one
      const now = new Set(rows().filter((x) => x.big3).map((x) => x.id));
      for (const id of targets()) now.has(id) ? now.delete(id) : now.add(id);
      void send("big3", [...now]);
    } else if (k === "d") confirmRun("보류 토글", targets(), () => void send("defer", targets()));
    else if (k === "c") confirmRun("오늘 완료 표시", targets(), () => void send("done", targets()));
    else if (k === "x") confirmRun("제거", targets(), () => void send("remove", targets()));
    else if (k === "g") (handled(), ask("하위그룹 이름:", (v) => v && void send("subgroup", [...targets(), v])));
    else if (k === "G") void send("subgroup", [...targets(), "--clear"]);
    else if (k === "[" && r) void send("shift", [r.id, "up"]);
    else if (k === "]" && r) void send("shift", [r.id, "down"]);
    else if (k === "r" && r) (handled(), ask("새 제목:", (v) => v && void send("rename", [r.id, v])));
    else if (k === "s" && r) (handled(), ask("작업 상태(비우면 해제):", (v) => void send("state", [r.id, v])));
    else if (k === "a") (handled(), ask("추가할 항목(오늘 끝낼 결과로):", (v) => v && void send("add", [v])));
    else if (k === "l" && r) (handled(), ask("이슈 키(비우면 해제):", (v) => void send("link", [r.id, v || "--clear"])));
    else if (k === "R") {
      handled();
      setMsg("Jira·PR 모으는 중…");
      void post("/api/scrum/sync", {}).then(async (res) => setMsg(((await res.json().catch(() => ({ msg: res.statusText }))) as { msg?: string }).msg ?? ""));
    }
    else if (k === "Enter" && r?.url) window.open(r.url, "_blank", "noopener");
  };
  const mark = (r: Row) => (r.big3 ? "★" : r.deferred ? "–" : "");
  return (
    <div style={{ display: "flex", "min-width": "0", "min-height": "0", height: "100%" }}>
    <main id="main" class="scrum-board" style={{ flex: "3", "min-width": "0", overflow: "auto" }}>
      <h1>
        스크럼 <span class="meta">{data()?.board.date ?? ""} · ? 단축키</span>
      </h1>
      <div style={{ display: "flex", gap: "1.5rem", "align-items": "flex-start" }}>
        <section tabindex="0" onKeyDown={key} aria-label="스크럼 보드 (단축키는 ?)" style={{ flex: "3", outline: "none", "min-width": "0" }}>
          <Show when={data() && !data()!.board.empty} fallback={<p class="meta">{data() ? "오늘 보드가 아직 없어. rhobot이 모으면 여기 뜬다." : "불러오는 중…"}</p>}>
            <For each={data()!.board.nodes} keyed={(n: BoardNode) => n.key}>
              {(node) => (
                <div style={{ "margin-bottom": "0.9rem" }}>
                  <h2 style={{ "font-size": "0.95rem", margin: "0 0 0.25rem" }}>
                    [{node().name}] <span class="meta">{node().stats}</span>
                  </h2>
                  <ul style={{ "list-style": "none", margin: "0", padding: "0" }}>
                    <For each={node().rows} keyed={(r: Row) => r.entity}>
                      {(r) => {
                        const index = () => rows().findIndex((x) => x.entity === r().entity);
                        const isCur = () => index() === cur();
                        return (
                          <li
                            onClick={() => setCur(index())}
                            style={{
                              "padding": "0.15rem 0.4rem",
                              "padding-left": `${0.4 + r().depth * 1.2}rem`,
                              "border-radius": "4px",
                              "cursor": "default",
                              "background": isCur() ? "var(--hover, rgba(127,127,127,0.18))" : sel().has(r().id) ? "rgba(127,127,127,0.1)" : "transparent",
                              "opacity": r().deferred ? "0.6" : "1",
                              "font-weight": r().kind === "subgroup" ? "600" : "400",
                            }}
                          >
                            <span class="meta" style={{ display: "inline-block", width: "2.6rem" }}>({r().id})</span>
                            <span style={{ display: "inline-block", width: "1rem" }}>{mark(r())}</span>
                            <span style={{ "text-decoration": r().done ? "line-through" : "none" }}>{r().text}</span>
                            <Show when={r().kind === "subgroup"}>
                              <span class="meta"> {r().count}건</span>
                            </Show>
                            <Show when={r().meta?.["status"]}>
                              <span class="meta"> · {String(r().meta?.["status"])}</span>
                            </Show>
                            <Show when={r().meta?.["draft"]}>
                              <span class="meta"> · draft</span>
                            </Show>
                          </li>
                        );
                      }}
                    </For>
                  </ul>
                </div>
              )}
            </For>
          </Show>
          <p class="meta" aria-live="polite" style={{ "white-space": "pre-wrap" }}>{msg()}</p>
          <Show when={help()}>
            <table class="meta">
              <tbody>
                <For each={HELP}>{(h) => <tr><td><kbd>{h[0]}</kbd></td><td>{h[1]}</td></tr>}</For>
              </tbody>
            </table>
          </Show>
        </section>
        <aside style={{ flex: "2", "min-width": "0" }}>
          <h2 style={{ "font-size": "0.95rem" }}>오늘 제출본 <span class="meta">{data()?.panes.today.date}</span></h2>
          <pre style={{ "white-space": "pre-wrap", "font-size": "0.85rem" }}>{data()?.panes.today.text ?? ""}</pre>
          <h2 style={{ "font-size": "0.95rem" }}>직전 스크럼 <span class="meta">{data()?.panes.last.date}</span></h2>
          <pre style={{ "white-space": "pre-wrap", "font-size": "0.85rem", opacity: "0.75" }}>{data()?.panes.last.text ?? ""}</pre>
        </aside>
      </div>
    </main>
    {/* The scrum is a session too: the thread that owns the daily scrum schedule, talked to right beside its board. */}
    <section aria-label="스크럼 세션" style={{ flex: "2", "min-width": "20rem", display: "grid", "grid-template-rows": "minmax(0,1fr)", "border-left": "1px solid var(--border)" }}>
      <Show when={data()?.thread} keyed fallback={<p class="meta" style={{ padding: "1rem" }}>{data() ? "스크럼 세션이 아직 없어. 평일 스크럼 예약을 건 스레드가 여기 붙는다." : ""}</p>}>
        {(t: string) => <ThreadView id={t} />}
      </Show>
    </section>
    </div>
  );
}
