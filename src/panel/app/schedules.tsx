import { createMemo, createSignal, For, Match, Show, Switch } from "solid-js";
import { byFrequency, cadence, type Cell, type Chip, dayTime, hhmm, hue, monthOf, scheduleHeadline, type ScheduleRow, until, weekOf } from "../schedules.ts";
import { kst } from "../time.ts";

export type TitledSchedule = ScheduleRow & { title?: string };
type View = "list" | "week" | "month";
const VIEWS: [View, string][] = [["list", "목록"], ["week", "주"], ["month", "월"]];
const SOON_MS = 3 * 3_600_000;

/** One schedule: its headline, cadence and thread, the latest runs as marks, and when it runs next. The id, cron and full text sit in the tooltip. */
function Row(props: { row: TitledSchedule; now: number }) {
  const x = () => props.row;
  const soon = () => !x().paused && x().next !== null && Date.parse(x().next as string) - props.now < SOON_MS;
  const thread = () => { const t = x().title ?? x().threadId; return t.length > 28 ? `${t.slice(0, 28)}…` : t; };
  return (
    <div class={`sched-row${soon() ? " soon" : ""}${x().paused ? " paused" : ""}`} title={`${[x().id, x().cron, x().skill && `skill ${x().skill}`].filter(Boolean).join(" · ")}\n\n${x().text}`}>
      <div class="sched-main">
        <div class="sched-title">{scheduleHeadline(x().text)}</div>
        <div class="sched-sub">{x().after === undefined ? cadence(x().cron) : <a href={`/threads/${encodeURIComponent(x().after as string)}`}>다른 대화의 배포를 기다림</a>} · <a href={`/threads/${encodeURIComponent(x().threadId)}`}>{thread()}</a></div>
      </div>
      <Show when={(x().runs ?? []).length > 0}>
        <span class="sched-runs">
          <For each={x().runs ?? []} keyed={false}>
            {(r) => <i class={`${r().ok === true ? "ok" : r().ok === false ? "bad" : ""}${r().by === "manual" ? " manual" : ""}`} title={`${kst(r().at)}${r().by === "manual" ? " (수동)" : ""} · ${r().ok === true ? "성공" : r().ok === false ? "실패" : "결과 미보고"}${r().note ? ` · ${r().note}` : ""}`} />}
          </For>
        </span>
      </Show>
      <div class="sched-next">
        <Show when={!x().paused} fallback={<b>일시정지</b>}>
          <Show when={x().next} fallback={<b class="meta">—</b>}>
            {(next) => <><b>{until(next(), props.now)}</b><span>{dayTime(next(), props.now)}</span></>}
          </Show>
        </Show>
      </div>
    </div>
  );
}

/** One schedule's run(s) in a calendar cell: its color, the time (×n when it runs several times there) and its headline; past runs are faded. */
function ChipView(props: { chip: Chip; now: number }) {
  const c = () => props.chip;
  const label = () => `${hhmm(c().times[0] as number)}${c().times.length > 1 ? ` ×${c().times.length}` : ""}`;
  return (
    <span class={`cal-ev${c().times.every((t) => t < props.now) ? " past" : ""}`} style={{ "--h": String(hue(c().row.id)) }} title={`${c().times.map(hhmm).join(", ")} · ${cadence(c().row.cron)}\n\n${c().row.text}`}>
      <b>{label()}</b> <span>{scheduleHeadline(c().row.text)}</span>
    </span>
  );
}

function Chips(props: { cell: Cell; now: number; max?: number }) {
  const max = () => props.max ?? props.cell.chips.length;
  return (
    <>
      <For each={props.cell.chips.slice(0, max())} keyed={false}>{(c) => <ChipView chip={c()} now={props.now} />}</For>
      <Show when={props.cell.chips.length > max()}><span class="cal-more">+{props.cell.chips.length - max()}</span></Show>
    </>
  );
}

function Week(props: { list: readonly ScheduleRow[]; now: number }) {
  const week = createMemo(() => weekOf(props.list, props.now));
  return (
    <>
      <div class="cal-range">{week().range}</div>
      <Show when={week().hours.length > 0} fallback={<p class="empty">이번 주에 도는 예약이 없어.</p>}>
        <div class="cal-week">
          <div class="cal-corner" />
          <For each={week().days} keyed={false}>{(d) => <div class={`cal-dh${d().today ? " today" : ""}`}>{d().name}<b>{d().date}</b></div>}</For>
          <For each={week().hours} keyed={false}>
            {(h) => (
              <>
                <div class="cal-hr">{h().hour}</div>
                <For each={h().cells} keyed={false}>{(c) => <div class={`cal-cell${c().today ? " today" : ""}`}><Chips cell={c()} now={props.now} /></div>}</For>
              </>
            )}
          </For>
        </div>
      </Show>
    </>
  );
}

function Month(props: { list: readonly ScheduleRow[]; now: number }) {
  const month = createMemo(() => monthOf(props.list, props.now));
  return (
    <>
      <div class="cal-range">{month().title}</div>
      <div class="cal-month">
        <For each={["월", "화", "수", "목", "금", "토", "일"]}>{(d) => <div class="cal-wd">{d}</div>}</For>
        <For each={month().days} keyed={false}>
          {(d) => <div class={`cal-day${d().out ? " out" : ""}${d().today ? " today" : ""}`}><span class="cal-dn">{d().date}</span><Chips cell={d()} now={props.now} max={3} /></div>}
        </For>
      </div>
    </>
  );
}

/** The Schedules card: a list by frequency, or this week or month as a calendar; the choice is remembered. */
export function Schedules(props: { list: readonly TitledSchedule[]; now: number }) {
  const saved = localStorage.getItem("rhobot.schedView");
  const [view, setView] = createSignal<View>(saved === "week" || saved === "month" ? saved : "list");
  const groups = createMemo(() => byFrequency(props.list));
  const pick = (v: View) => {
    localStorage.setItem("rhobot.schedView", v);
    setView(v);
  };
  return (
    <section class="panel-card">
      <div class="sv-head">
        <h2>Schedules</h2>
        <div class="sv-tabs">
          <For each={VIEWS}>{([v, label]) => <button type="button" aria-pressed={view() === v ? "true" : "false"} onClick={() => pick(v)}>{label}</button>}</For>
        </div>
      </div>
      <Switch>
        <Match when={view() === "list"}>
          <div class="sched">
            <For each={groups()} keyed={(g: { name: string }) => g.name} fallback={<p class="empty">None.</p>}>
              {(g) => (
                <div class="sched-group">
                  <h3 class="sched-group-h">{g().name}</h3>
                  <For each={g().rows} keyed={(x: TitledSchedule) => x.id}>{(x) => <Row row={x()} now={props.now} />}</For>
                </div>
              )}
            </For>
          </div>
        </Match>
        <Match when={view() === "week"}><Week list={props.list} now={props.now} /></Match>
        <Match when={view() === "month"}><Month list={props.list} now={props.now} /></Match>
      </Switch>
    </section>
  );
}
