import { Cron } from "croner";

/** A schedule as the Status page lists it: next due (null when paused or spent) and its latest runs, oldest first. */
export type ScheduleRow = { id: string; threadId: string; text: string; next: string | null; cron?: string; after?: string; skill?: string; paused?: true; runs?: { at: string; by: "due" | "manual"; ok?: boolean; note?: string }[] };

export const WEEKDAYS = ["일", "월", "화", "수", "목", "금", "토"];

/** A cron's cadence in words for the common "m h * * dow" shapes ("평일 15:40", "매주 월 10:00", "매일 10·14시"); any other shape stays the raw expression. */
export function cadence(cron: string | undefined): string {
  if (cron === undefined) return "한 번";
  const [m, h, dom, mon, dow, extra] = cron.trim().split(/\s+/);
  if (extra !== undefined || dom !== "*" || mon !== "*" || !/^\d+$/.test(m ?? "") || !/^\d+(,\d+)*$/.test(h ?? "") || !/^(\*|1-5|\d(,\d)*)$/.test(dow ?? "")) return cron;
  const hours = (h as string).split(",");
  const time = hours.length > 1 ? `${hours.join("·")}시${m === "0" ? "" : ` ${m}분`}` : `${(h as string).padStart(2, "0")}:${(m as string).padStart(2, "0")}`;
  const days = dow === "*" ? "매일" : dow === "1-5" ? "평일" : `매주 ${(dow as string).split(",").map((d) => WEEKDAYS[Number(d) % 7]).join("·")}`;
  return `${days} ${time}`;
}

/** A schedule's text cut to a headline: the part before its first ":" or "(" when that is short, else the first 60 characters. */
export function scheduleHeadline(text: string): string {
  const line = text.trim().replace(/\s+/g, " ");
  const cut = line.search(/[:：(]/);
  const head = cut > 0 && cut <= 40 ? line.slice(0, cut).trim() : line;
  return head.length > 60 ? `${head.slice(0, 60)}…` : head;
}

/** How far off a time is, in the coarsest unit that fits ("3분 뒤", "2시간 뒤", "4일 뒤"). */
export function until(iso: string, now: number): string {
  const minutes = Math.round((new Date(iso).getTime() - now) / 60_000);
  if (minutes < 1) return "곧";
  if (minutes < 60) return `${minutes}분 뒤`;
  if (minutes < 24 * 60) return `${Math.round(minutes / 60)}시간 뒤`;
  return `${Math.round(minutes / (24 * 60))}일 뒤`;
}

const KST_MS = 9 * 3_600_000;
const DAY_MS = 86_400_000;
/** KST midnight (epoch ms) of the day holding ms. */
const kstDay = (ms: number) => Math.floor((ms + KST_MS) / DAY_MS) * DAY_MS - KST_MS;
/** A KST wall-clock view of ms, read with the getUTC* methods. */
const kstDate = (ms: number) => new Date(ms + KST_MS);
export const hhmm = (ms: number) => kstDate(ms).toISOString().slice(11, 16);

/** A time as a short KST label: "오늘 15:40", "내일 11:00", else "12/14 (월) 10:00". */
export function dayTime(iso: string, now: number): string {
  const ms = new Date(iso).getTime();
  const days = Math.round((kstDay(ms) - kstDay(now)) / DAY_MS);
  const at = kstDate(ms);
  return days === 0 ? `오늘 ${hhmm(ms)}` : days === 1 ? `내일 ${hhmm(ms)}` : `${at.getUTCMonth() + 1}/${at.getUTCDate()} (${WEEKDAYS[at.getUTCDay()]}) ${hhmm(ms)}`;
}

/** How often a schedule runs, as the list's group heading; the order here is the order the groups are shown in. */
export const FREQUENCIES = ["매시", "매일", "평일", "주간", "월간", "기타", "한 번"] as const;

/** The frequency group of a cron: more than once a day (a wildcard, step or range in the minute or hour) is 매시, whatever the days. */
export function frequency(cron: string | undefined): (typeof FREQUENCIES)[number] {
  if (cron === undefined) return "한 번";
  const [m, h, dom, mon, dow, extra] = cron.trim().split(/\s+/);
  if (extra !== undefined || dow === undefined) return "기타";
  if (/[*\/-]/.test(m as string) || /[*\/-]/.test(h as string)) return "매시";
  if (mon !== "*") return "기타";
  if (dom !== "*") return dow === "*" ? "월간" : "기타";
  if (dow === "*") return "매일";
  return dow === "1-5" ? "평일" : "주간";
}

/** The schedules by frequency, soonest first inside a group; paused or spent ones (next null) go last. */
export function byFrequency<T extends ScheduleRow>(schedules: readonly T[]): { name: string; rows: T[] }[] {
  const when = (x: ScheduleRow) => (x.next === null ? Number.MAX_VALUE : new Date(x.next).getTime());
  const sorted = [...schedules].sort((a, b) => when(a) - when(b));
  return FREQUENCIES.map((name) => ({ name, rows: sorted.filter((x) => frequency(x.cron) === name) })).filter((g) => g.rows.length > 0);
}

/** A stable hue per schedule, so the same schedule keeps its color across the week and month views. */
export const hue = (id: string) => [...id].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);

/** Every run of the (unpaused) schedules in [from, to): a cron's runs in Asia/Seoul, a one-shot's due time; soonest first. */
export function occurrences(schedules: readonly ScheduleRow[], from: number, to: number): { at: number; row: ScheduleRow }[] {
  const out: { at: number; row: ScheduleRow }[] = [];
  for (const row of schedules) {
    if (row.paused) continue;
    if (row.cron === undefined) {
      const at = row.next === null ? NaN : Date.parse(row.next);
      if (at >= from && at < to) out.push({ at, row });
      continue;
    }
    let cron: Cron;
    try {
      cron = new Cron(row.cron, { timezone: "Asia/Seoul", paused: true });
    } catch {
      continue;
    }
    let after = new Date(from - 1);
    for (let i = 0; i < 500; i++) {
      const next = cron.nextRun(after);
      if (next === null || next.getTime() >= to) break;
      out.push({ at: next.getTime(), row });
      after = next;
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

/** One schedule's runs inside one calendar cell. */
export type Chip = { row: ScheduleRow; times: number[] };
export type Cell = { today: boolean; chips: Chip[] };

/** Runs grouped by schedule, in the order each first runs. */
function chips(occ: readonly { at: number; row: ScheduleRow }[]): Chip[] {
  const groups = new Map<string, Chip>();
  for (const o of occ) {
    const g = groups.get(o.row.id);
    if (g) g.times.push(o.at);
    else groups.set(o.row.id, { row: o.row, times: [o.at] });
  }
  return [...groups.values()];
}

/** This week (Mon–Sun, KST): its days, and a row for each hour that has a run, a cell per day. */
export function weekOf(schedules: readonly ScheduleRow[], now: number): { range: string; days: { name: string; date: number; today: boolean }[]; hours: { hour: string; cells: Cell[] }[] } {
  const today = kstDay(now);
  const start = today - ((kstDate(now).getUTCDay() + 6) % 7) * DAY_MS;
  const occ = occurrences(schedules, start, start + 7 * DAY_MS);
  const days = Array.from({ length: 7 }, (_, i) => start + i * DAY_MS);
  const md = (ms: number) => `${kstDate(ms).getUTCMonth() + 1}/${kstDate(ms).getUTCDate()}`;
  const hours = [...new Set(occ.map((o) => kstDate(o.at).getUTCHours()))].sort((a, b) => a - b);
  return {
    range: `${md(start)} – ${md(start + 6 * DAY_MS)}`,
    days: days.map((d) => ({ name: WEEKDAYS[kstDate(d).getUTCDay()] as string, date: kstDate(d).getUTCDate(), today: d === today })),
    hours: hours.map((h) => ({
      hour: `${String(h).padStart(2, "0")}:00`,
      cells: days.map((d) => ({ today: d === today, chips: chips(occ.filter((o) => kstDay(o.at) === d && kstDate(o.at).getUTCHours() === h)) })),
    })),
  };
}

/** This month (KST) as whole weeks Mon–Sun; out marks the days of the months beside it. */
export function monthOf(schedules: readonly ScheduleRow[], now: number): { title: string; days: (Cell & { date: number; out: boolean })[] } {
  const today = kstDay(now);
  const n = kstDate(now);
  const first = Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), 1) - KST_MS;
  const nextMonth = Date.UTC(n.getUTCFullYear(), n.getUTCMonth() + 1, 1) - KST_MS;
  const start = first - ((kstDate(first).getUTCDay() + 6) % 7) * DAY_MS;
  const weeks = Math.ceil((nextMonth - start) / DAY_MS / 7);
  const occ = occurrences(schedules, start, start + weeks * 7 * DAY_MS);
  return {
    title: `${n.getUTCFullYear()}년 ${n.getUTCMonth() + 1}월`,
    days: Array.from({ length: weeks * 7 }, (_, i) => {
      const d = start + i * DAY_MS;
      return { date: kstDate(d).getUTCDate(), today: d === today, out: d < first || d >= nextMonth, chips: chips(occ.filter((o) => kstDay(o.at) === d)) };
    }),
  };
}
