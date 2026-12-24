import { createEffect, createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { type Follower, type FollowerDay, followerMonth, kstToday, NETWORKS, shiftMonth, type Tally } from "../followers.ts";
import { getJson, live, onPage, tellLine } from "./api.ts";

const STYLE = `
.fw-head{display:flex;align-items:center;gap:.5rem;margin-bottom:.5rem}.fw-head b{font-size:1.05rem}.fw-head .meta{margin-left:auto}
.fw .plus{color:var(--ok)}.fw .minus{color:var(--danger)}
.fw button.cal-day{appearance:none;box-sizing:border-box;width:100%;height:100%;margin:0;padding:.3rem;border:0;border-radius:0;background:none;color:inherit;font:inherit;text-align:left;align-items:stretch;justify-content:flex-start}
.fw .cal-month>div.fw-cell{padding:0}.fw .fw-cell.out{background:var(--sunken)}
.fw button.cal-day:not(:disabled){cursor:pointer}.fw button.cal-day:disabled{opacity:1}
.fw button.cal-day.today{background:color-mix(in srgb,var(--accent) 6%,transparent)}
.fw button.cal-day[aria-pressed=true]{box-shadow:inset 0 0 0 2px var(--accent)}
.fw-n{font-size:12px;color:var(--muted);font-variant-numeric:tabular-nums;white-space:nowrap}.fw-d{font-size:14px;font-weight:600;font-variant-numeric:tabular-nums;display:flex;flex-wrap:wrap;gap:0 .4em}
.fw-day{margin-top:1.25rem}.fw-day h3{margin:1rem 0 .4rem;font-size:.9rem}
.fw-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:.4rem}
.fw-card{display:flex;align-items:center;gap:.55rem;min-width:0;padding:.4rem .55rem;border:1px solid var(--border);border-radius:var(--radius-sm);background:var(--surface);color:inherit;text-decoration:none}a.fw-card:hover{border-color:var(--border-strong)}
.fw-card img,.fw-card i{flex:none;width:2.25rem;height:2.25rem;border-radius:50%;object-fit:cover;background:var(--sunken)}
.fw-card span{min-width:0;display:flex;flex-direction:column;line-height:1.35}.fw-card b,.fw-card small{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.fw-card small{color:var(--muted)}
@media (max-width:600px){.fw-n.sub{display:none}.fw-n{font-size:11px}.fw-d{font-size:12px}.fw button.cal-day{padding:.15rem}}
`;

type Net = (typeof NETWORKS)[number][0];
const SECTIONS = [["added", "들어온 사람"], ["removed", "나간 사람"], ["renamed", "핸들을 바꾼 사람"]] as const;
const profile = (net: Net, handle: string) => (net === "x" ? `https://x.com/${handle}` : `https://bsky.app/profile/${handle}`);
const changed = (t: Tally | undefined) => SECTIONS.some(([k]) => (t?.[k]?.length ?? 0) > 0);

function Card(props: { net: Net; who: Follower }) {
  const w = () => props.who;
  const under = () => (w().gone ? "계정이 없어짐" : w().from ? `전에는 @${w().from}` : w().followers ? `팔로워 ${w().followers}` : "");
  return (
    <a class="fw-card" href={profile(props.net, w().handle)} target="_blank" rel="noreferrer">
      <Show when={w().avatar} fallback={<i />}>{(src) => <img src={src()} alt="" loading="lazy" referrerpolicy="no-referrer" />}</Show>
      <span><b>{w().name || w().handle}</b><small>@{w().handle}</small><Show when={under()}><small>{under()}</small></Show></span>
    </a>
  );
}

const Delta = (props: { tally: Tally }) => (
  <>
    <Show when={(props.tally.added?.length ?? 0) > 0}><span class="plus">+{props.tally.added?.length}</span></Show>
    <Show when={(props.tally.removed?.length ?? 0) > 0}><span class="minus">−{props.tally.removed?.length}</span></Show>
  </>
);

/** One day opened: who came, went and changed handle, by network. */
function Day(props: { day: FollowerDay }) {
  const d = () => props.day;
  return (
    <section class="fw-day">
      <b>{Number(d().date.slice(5, 7))}월 {Number(d().date.slice(8))}일</b>
      <Show when={d().since}>{(s) => <span class="meta"> {Number(s().slice(5, 7))}/{Number(s().slice(8))}에 잰 것과 비교</span>}</Show>
      <Show when={d().note}>{(n) => <p class="meta">{n()}</p>}</Show>
      <For each={NETWORKS}>
        {([net, label]) => (
          <Show when={d()[net]}>
            {(t) => (
              <>
                <h3>{label} <span class="meta">{t().count.toLocaleString("ko-KR")}명{changed(t()) ? "" : d().since ? " · 변화 없음" : " · 처음 잰 날"}</span></h3>
                <For each={SECTIONS}>
                  {([key, title]) => (
                    <Show when={(t()[key]?.length ?? 0) > 0}>
                      <p class="meta">{title}</p>
                      <div class="fw-grid"><For each={t()[key] ?? []} keyed={(w: Follower) => w.handle}>{(w) => <Card net={net} who={w()} />}</For></div>
                    </Show>
                  )}
                </For>
              </>
            )}
          </Show>
        )}
      </For>
    </section>
  );
}

/** 팔로워: a month of daily counts; a day opens to the accounts behind its numbers. It opens on the newest count. */
export function FollowersView() {
  const [days, setDays] = createSignal<FollowerDay[] | undefined>(undefined);
  const [failed, setFailed] = createSignal(false);
  const [picked, setPicked] = createSignal<string | undefined>(undefined);
  const [turned, setTurned] = createSignal<string | undefined>(undefined);
  onSettled(() => {
    let gone = false;
    const stop = live(async () => {
      const d = await getJson<{ days: FollowerDay[] }>("/api/page/followers");
      if (gone) return;
      setFailed(d === undefined);
      if (d) setDays(d.days);
    }, (run) => onPage("followers", run));
    return () => {
      gone = true;
      stop();
    };
  });
  const today = () => kstToday(Date.now());
  const month = createMemo(() => turned() ?? today().slice(0, 7));
  const view = createMemo(() => followerMonth(days() ?? [], month()));
  const open = createMemo(() => (days() ?? []).find((d) => d.date === picked()) ?? (days() ?? []).filter((d) => d.date.startsWith(month())).at(-1));
  createEffect(() => { const d = days()?.at(-1); return d?.x && `X ${d.x.count.toLocaleString("ko-KR")}명 · ${Number(d.date.slice(5, 7))}/${Number(d.date.slice(8))}`; }, (line) => tellLine("followers", line));
  const turn = (n: number) => { setTurned(shiftMonth(month(), n)); setPicked(undefined); };
  return (
    <div class="app-scroll fw">
      <style>{STYLE}</style>
      <Show when={days()} fallback={<p class="meta">{failed() ? "지금은 읽지 못했어. 다시 해 보는 중이야." : "불러오는 중…"}</p>}>
        <div class="fw-head">
          <button type="button" aria-label="지난달" onClick={() => turn(-1)}>‹</button>
          <b>{view().title}</b>
          <button type="button" aria-label="다음 달" disabled={month() >= today().slice(0, 7)} onClick={() => turn(1)}>›</button>
          <span class="meta">X 이달 <span class="plus">+{view().plus}</span> <span class="minus">−{view().minus}</span></span>
        </div>
        <div class="cal-month">
          <For each={["월", "화", "수", "목", "금", "토", "일"]}>{(d) => <div class="cal-wd">{d}</div>}</For>
          <For each={view().cells} keyed={false}>
            {(c) => (
              <div class={`fw-cell${c().out ? " out" : ""}`}>
                <button type="button" class={`cal-day${c().out ? " out" : ""}${c().date === today() ? " today" : ""}`} disabled={c().found === undefined} aria-pressed={c().found !== undefined && open()?.date === c().date ? "true" : "false"} onClick={() => setPicked(c().date)}>
                  <span class="cal-dn">{c().day}</span>
                  <Show when={c().found?.x}>{(t) => <><span class="fw-d"><Delta tally={t()} /></span><span class="fw-n">{t().count.toLocaleString("ko-KR")}</span></>}</Show>
                  <Show when={changed(c().found?.bluesky) ? c().found?.bluesky : undefined}>{(t) => <span class="fw-n sub">Bluesky <Delta tally={t()} /></span>}</Show>
                  <Show when={c().found?.note}><span class="fw-n" title={c().found?.note}>⚠️</span></Show>
                </button>
              </div>
            )}
          </For>
        </div>
        <Show when={open()} fallback={<p class="meta">이달엔 잰 기록이 없어.</p>}>{(d) => <Day day={d()} />}</Show>
      </Show>
    </div>
  );
}
