import { createMemo, createSignal, For, Show } from "solid-js";
import { deployCard, type Layer } from "../deploy.ts";
import { post, refresh } from "./api.ts";
import { Fields, Fold } from "./messages.tsx";
import type { Req } from "../log-types.ts";

const HELD = { review: "AI 리뷰 중", approved: "승인됨" };

/**
 * A stack of deploy approvals as one question. A layer always deploys with every layer below it, so the range is one
 * choice: the layer to deploy up to (the top one until the user picks another). Each layer can still be discarded alone.
 */
export function Stack(props: { name: string; stack: Layer[]; reqs: Req[] }) {
  // Answered layers leave at once; a refused answer brings them back.
  let left: ReadonlySet<string> = new Set();
  const [hidden, setHidden] = createSignal(left);
  const [pick, setPick] = createSignal<string | undefined>(undefined);
  const layers = createMemo(() => props.stack.filter((l) => !hidden().has(l.id)));
  const reqOf = (id: string) => props.reqs.find((r) => r.id === id);
  const upto = createMemo(() => {
    const open = layers().filter((l) => reqOf(l.id) !== undefined);
    const end = open.find((l) => l.id === pick()) ?? open.at(-1);
    return end === undefined ? -1 : layers().indexOf(end);
  });
  const answer = async (id: string, option: 0 | 1, ids: string[]) => {
    const text = reqOf(id)?.options?.[option];
    if (text === undefined) return;
    setHidden((left = new Set([...left, ...ids])));
    const why = await post("/api/requests/answer", { id, text }).then(async (res) => (res.ok ? undefined : await res.text()), (e: unknown) => String(e));
    if (why !== undefined) {
      setHidden((left = new Set([...left].filter((x) => !ids.includes(x)))));
      toast(why);
    }
    refresh();
  };
  const deploy = () => {
    const range = layers().slice(0, upto() + 1);
    const end = range.at(-1);
    if (end !== undefined) void answer(end.id, 0, range.map((l) => l.id));
  };
  return (
    <div class="item stack" hidden={upto() < 0}>
      <details>
        <summary class="q">🚀 배포 승인 대기 {layers().length}층 · {layers().at(-1)?.reason}</summary>
        <ol>
          <For each={[...layers()].reverse()} keyed={(l: Layer) => l.id}>
            {(l, i) => {
              const at = () => layers().length - 1 - i();
              const fields = () => (deployCard(reqOf(l().id)?.question ?? "")?.fields ?? []).map(([k, v]) => ({ k, v }));
              return (
                <li class={at() <= upto() ? "in" : ""}>
                  <div class="what">
                    <label title="이 층까지 배포">
                      <input type="radio" name={props.name} checked={at() === upto()} disabled={reqOf(l().id) === undefined} onChange={() => setPick(l().id)} />
                      <span>{l().reason} <span class="meta">{l().sha.slice(0, 8)}{l().stat ? ` · ${l().stat}` : ""}{l().held ? ` · ${HELD[l().held as "review" | "approved"]}` : ""}</span></span>
                    </label>
                    <Show when={fields().length > 0}><Fold class="raw" head="자세히"><Fields list={fields()} /></Fold></Show>
                  </div>
                  <Show when={reqOf(l().id)}><button type="button" title="이 층만 버리기" onClick={() => void answer(l().id, 1, [l().id])}>버리기</button></Show>
                </li>
              );
            }}
          </For>
        </ol>
      </details>
      <p>
        <button type="button" onClick={deploy}>{upto() === layers().length - 1 ? `${layers().length}층 모두 배포` : `아래 ${upto() + 1}층만 배포`}</button>
      </p>
    </div>
  );
}
