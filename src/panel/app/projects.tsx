import { createEffect, createSignal, For, onSettled, Show } from "solid-js";
import { autolink, emptyLine } from "../format.ts";
import { linkNotes } from "../notes.ts";
import type { ProjectRow } from "../panel.ts";
import { markdown } from "../whats-new.ts";
import { getJson, live, onPage, setBookmarkTopic, tellLine } from "./api.ts";

const STYLE = `
.pj details{border-bottom:1px solid var(--border)}
.pj summary{display:flex;align-items:baseline;gap:.6rem;padding:.7rem .25rem;cursor:pointer;list-style:none}.pj summary::-webkit-details-marker{display:none}
.pj summary:hover{background:var(--sunken)}.pj summary:focus-visible{outline:2px solid var(--accent);outline-offset:-2px}
.pj summary b{flex:none;max-width:45%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pj summary .next{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--muted)}
.pj summary .st{flex:none;font-size:12px;color:var(--muted)}.pj summary .st.on{color:var(--ok)}.pj summary .st.ask{color:var(--danger)}
.pj details[open] .next{visibility:hidden}
.pj .in{padding:0 .25rem 1rem}.pj .in>p:first-child{margin-top:0}.pj .acts{display:flex;gap:.75rem;align-items:center;font-size:13px}
`;
const STATE = { active: "진행 중", paused: "쉬는 중", done: "끝남" } as const;

/** What a project's row says at its end: a thread of it that waits on the user or works now comes before its own state. */
const said = (p: ProjectRow) => (p.asks ? { text: "답 기다림", tone: "ask" } : p.busy ? { text: "작업 중", tone: "on" } : { text: STATE[p.state], tone: "" });

/** 프로젝트: the user's projects, a line each with what comes next; a line opens to its note, whose thread links open the work. */
export function ProjectsView() {
  const [list, setList] = createSignal<ProjectRow[] | undefined>(undefined);
  const [failed, setFailed] = createSignal(false);
  onSettled(() => {
    let gone = false;
    const stop = live(async () => {
      const d = await getJson<{ projects: ProjectRow[] }>("/api/page/projects");
      if (gone) return;
      setFailed(d === undefined);
      if (d) setList(d.projects);
    }, (run) => onPage("projects", run));
    return () => {
      gone = true;
      stop();
    };
  });
  createEffect(() => list()?.filter((p) => p.state === "active").map((p) => p.title).join(", "), (line) => tellLine("projects", line));
  const html = (p: ProjectRow) => linkNotes(autolink(markdown(p.body.replace(/^\s*# .*\n?/, ""))), p.links).replace(/(<a class="note-link" href=")#/g, "$1/notes#");
  return (
    <div class="app-scroll pj">
      <style>{STYLE}</style>
      <Show when={(list()?.length ?? 0) > 0} fallback={<p class="meta">{emptyLine(list() !== undefined, failed(), "아직 프로젝트가 없어. 대화에서 프로젝트로 관리하자고 하면 여기 생겨.")}</p>}>
        <For each={list() ?? []} keyed={(p: ProjectRow) => p.path}>
          {(p) => (
            <details>
              <summary>
                <b title={p().title}>{p().title}</b>
                <span class="next" title={p().next}>{p().next ?? ""}</span>
                <span class={`st ${said(p()).tone}`}>{said(p()).text}</span>
              </summary>
              <div class="in">
                <Show when={p().description}>{(d) => <p>{d()}</p>}</Show>
                <div class="news-body" innerHTML={html(p())} />
                <div class="acts">
                  <button type="button" class="quiet" title="다음에 보내는 메시지에 이 프로젝트가 붙는다" onClick={() => setBookmarkTopic({ kind: "note", id: p().path, url: "", text: p().title })}>이 프로젝트로 말하기</button>
                  <a href={`/notes#${p().uuid ?? encodeURI(p().path.replace(/(?:\/index)?\.md$/, ""))}`}>노트에서 고치기</a>
                  <Show when={p().edited}>{(at) => <span class="meta">{at()} 수정</span>}</Show>
                </div>
              </div>
            </details>
          )}
        </For>
      </Show>
    </div>
  );
}
