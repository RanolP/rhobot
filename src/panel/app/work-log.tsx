import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { underTurns, type WorkEntry } from "../work.ts";
import type { WorkApp } from "../windows.ts";
import { Fold } from "./messages.tsx";
import { type Follow, followEnd } from "./scroll.ts";

type CallEntry = Extract<WorkEntry, { kind: "call" }>;
type TurnEntry = Extract<WorkEntry, { kind: "turn" }>;
const turnIn = (e: WorkEntry): TurnEntry | undefined => (e.kind === "turn" ? e : undefined);
const when = (at: string) => new Date(at).toLocaleString("ko-KR", { timeZone: "Asia/Seoul", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" });

/** Calls under what each stretch of them was for, growing at the end. */
export function Record(props: { label: string; entries: readonly WorkEntry[]; head?: JSX.Element; row: (e: () => CallEntry) => JSX.Element; hold?: (hold: () => void) => void }) {
  const [away, setAway] = createSignal(false);
  let box!: HTMLDivElement;
  let list!: HTMLDivElement;
  let follow: Follow | undefined;
  onSettled(() => {
    follow = followEnd(box, list, setAway);
    props.hold?.(() => follow?.hold());
    return () => follow?.stop();
  });
  return (
    <div class="wk-wrap">
      <div class="wk-body" ref={box} tabindex="0" aria-label={props.label}>
        <div ref={list}>
          {props.head}
          <For each={props.entries} keyed={(e: WorkEntry) => e.id}>
            {(e) => <Show when={turnIn(e())} fallback={props.row(() => e() as CallEntry)}>{(t) => <p class="wk-when" title={t().text}><time datetime={t().at}>{when(t().at)}</time>{t().text}</p>}</Show>}
          </For>
        </div>
      </div>
      <Show when={away()}><button type="button" class="to-end" title="맨 아래로" aria-label="맨 아래로" onClick={() => follow?.toEnd()}>↓</button></Show>
    </div>
  );
}

/** One thing done: what, to what, and how it went. What a command printed is folded under it. */
function Line(props: { entry: CallEntry }) {
  const c = () => props.entry;
  const about = () => c().target ?? c().find ?? (c().use === undefined ? c().cmd : undefined);
  const printed = () => { const o = c().out; return o === undefined || c().use !== undefined ? undefined : [o, c().rest].filter(Boolean).join("\n"); };
  return (
    <div class={{ "wk-did-row": true, failed: c().failed === true }}>
      <b title={c().cmd}>{c().verb}</b>
      <div>
        <Show when={about()}>{(a) => <p title={a()} class={{ typed: c().target === undefined }}>{a()}</p>}</Show>
        <Show when={c().note}>{(n) => <p class="note" title={n()}>{n()}</p>}</Show>
        <Show when={c().use !== undefined && c().out}>{(o) => <p class="note">{o()}</p>}</Show>
        <Show when={printed()}>{(o) => <Fold class="wk-rest" head={`${o().split("\n").length}줄 출력${c().cut ? " (뒤는 잘림)" : ""}`}><div class="wk-out">{o()}</div></Fold>}</Show>
        <Show when={c().shot}>{(s) => <img class="shot" loading="lazy" alt="화면 사진" src={s()} />}</Show>
      </div>
      <Show when={!c().pending} fallback={<i class="wk-cursor" role="img" aria-label="하는 중" />}>
        <Show when={c().failed}><i class="wk-end" role="img" aria-label="실패" title="실패">✗</i></Show>
      </Show>
    </div>
  );
}

/** The window of one kind of work: a line for each thing done there. more: older ones were left out. */
export function Log(props: { app: WorkApp; name: string; entries: readonly WorkEntry[]; more: boolean; older: (hold: () => void) => void }) {
  let hold = () => {};
  const rows = createMemo(() => underTurns(props.entries, (e) => e.app === props.app));
  /** Lines are always all there; only what was typed can be missing. */
  const partial = () => props.more && rows().some((e) => e.kind === "call" && e.use === undefined);
  return (
    <div class="wk-log">
      <Record
        label={`${props.name} 기록`}
        entries={rows()}
        hold={(h) => (hold = h)}
        head={<Show when={partial()}><button type="button" class="wk-older" onClick={() => props.older(hold)}>이전 기록 더 보기</button></Show>}
        row={(e) => <Line entry={e()} />}
      />
    </div>
  );
}
