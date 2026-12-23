import { createMemo, createSignal, For, Show } from "solid-js";
import type { Layer } from "../deploy.ts";
import type { Req } from "../log-types.ts";
import { post, refresh } from "./api.ts";
import { Stack } from "./stack.tsx";

export type AskGroup = { key: string; reqs: Req[]; stack?: Layer[] };
/** One entry of the open questions: a stack of deploy approvals, or a single request. */
export const Asked = (props: { group: AskGroup }) => (
  <Show when={props.group.stack} fallback={<Request req={props.group.reqs[0] as Req} />}>
    {(stack) => <Stack name={props.group.key} stack={stack()} reqs={props.group.reqs} />}
  </Show>
);

/** An open request: the first line of the question (the rest folds, a deploy approval carries a long diffstat), its answer controls and a close button. */
function Request(props: { req: Req }) {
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
