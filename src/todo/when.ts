/**
 * When a to-do is, as loosely as the user knows it: "around 3", "from 3, no idea until when", "some time before 7". A
 * calendar makes one invent the missing half (an end, an exact minute), and the invented part then reads as a fact.
 *
 * Stored as one line after ISO 8601-2 (EDTF), times in Asia/Seoul: an edge is a day or a minute (2026-12-28,
 * 2026-12-28T15:00) with ~ when it is approximate (~ alone: half an hour either way, a day for a bare day; ~3h, ~3d: that
 * much). One edge is a moment, A/B from A to B, A/.. from A with no known end, ../B some time before B.
 *
 * Used by the host and the panel's browser code alike, so nothing here may import node modules.
 */
export type Edge = { /** Minutes from the epoch on the Seoul wall clock (a bare day: its midnight). */ at: number; day?: true; about?: number };
export type When = { at: Edge } | { from: Edge; to?: Edge } | { from?: undefined; to: Edge };

const DAY = 1440;
const HALF = 30;
const EDGE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?(~(?:(\d{1,3})([mhd]))?)?$/;
const UNIT = { m: 1, h: 60, d: DAY } as const;
export const WHEN_FORMAT = "2026-12-28T15:00~ (around 3pm), 2026-12-28T15:00/.. (from 3pm, end unknown), ../2026-12-28T19:00 (some time before 7pm), 2026-12-28T15:00/2026-12-28T17:00~, 2026-12-28 (that day), 2026-12-28T15:00~3h (some time in the afternoon)";

/** Now on the Seoul wall clock, in minutes from the epoch. */
export const wall = (ms: number): number => Math.floor(ms / 60_000) + 9 * 60;
const midnight = (at: number): number => Math.floor(at / DAY) * DAY;
const pad = (n: number) => String(n).padStart(2, "0");

function parseEdge(text: string): Edge | undefined {
  const m = EDGE.exec(text);
  if (!m) return undefined;
  const date = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (new Date(date).toISOString().slice(0, 10) !== text.slice(0, 10)) return undefined;
  const [h, min] = [Number(m[4] ?? 0), Number(m[5] ?? 0)];
  if (h > 23 || min > 59) return undefined;
  const timed = m[4] !== undefined;
  const about = m[6] === undefined ? undefined : m[7] === undefined ? (timed ? HALF : DAY) : Number(m[7]) * UNIT[m[8] as keyof typeof UNIT];
  return { at: date / 60_000 + h * 60 + min, ...(timed ? {} : { day: true as const }), ...(about ? { about } : {}) };
}

/** The stored line as a When; undefined when it is not one. */
export function parseWhen(text: string): When | undefined {
  const parts = text.trim().split("/");
  if (parts.length === 1) {
    const at = parseEdge(parts[0] as string);
    return at && { at };
  }
  if (parts.length !== 2) return undefined;
  const [a, b] = parts as [string, string];
  const [from, to] = [parseEdge(a), parseEdge(b)];
  if ((from === undefined && a !== "..") || (to === undefined && b !== "..")) return undefined;
  if (from !== undefined && to !== undefined) return endOf(to) >= from.at ? { from, to } : undefined;
  return from !== undefined ? { from } : to !== undefined ? { to } : undefined;
}

function formatEdge(e: Edge): string {
  const iso = new Date(e.at * 60_000).toISOString();
  const size = e.about === undefined ? "" : e.about === (e.day ? DAY : HALF) ? "~" : e.about % DAY === 0 ? `~${e.about / DAY}d` : e.about % 60 === 0 ? `~${e.about / 60}h` : `~${e.about}m`;
  return iso.slice(0, e.day ? 10 : 16) + size;
}

export function formatWhen(w: When): string {
  return "at" in w ? formatEdge(w.at) : `${w.from ? formatEdge(w.from) : ".."}/${w.to ? formatEdge(w.to) : ".."}`;
}

/** The last minute an edge can mean. */
function endOf(e: Edge): number {
  return e.at + (e.day ? DAY : 0) + (e.about ?? 0);
}
const startOf = (e: Edge) => e.at - (e.about ?? 0);

/** Where a When sits in a list by time: its earliest start, or the limit it must come before. */
export const whenOrder = (w: When): number => ("at" in w ? startOf(w.at) : w.from ? startOf(w.from) : (w.to as Edge).at + ((w.to as Edge).day ? DAY : 0));

/** Whether nothing of it is left. A moment lasts an hour more, and one with no known end until 4 the next morning. */
export function isPast(w: When, now: number): boolean {
  if ("at" in w) return now >= endOf(w.at) + (w.at.day ? 0 : 60);
  return now >= (w.from && !w.to ? midnight(w.from.at) + DAY + 4 * 60 : endOf(w.to as Edge));
}

/** Whether it can be going on at this minute; a limit counts on its own day. A bare day has no hour, so it is never "now". */
export function isNow(w: When, now: number): boolean {
  const first = "at" in w ? w.at : (w.from ?? w.to);
  if (first.day || isPast(w, now)) return false;
  return now >= ("at" in w || w.from ? startOf(first) : midnight(first.at - 1));
}

/**
 * What to draw: sure (it is then), maybe (it may be then) and open (it goes on, nobody knows how long). Lighter for bounds
 * that are only possible and a fade for no bound at all: the readings with the fewest errors in Gschwandtner et al.,
 * "Visual Encodings of Temporal Uncertainty" (2015).
 */
export type Stretch = { from: number; to: number; kind: "sure" | "maybe" | "open" };
export function stretches(w: When): Stretch[] {
  if ("at" in w) return w.at.day || w.at.about ? [{ from: startOf(w.at), to: endOf(w.at), kind: "maybe" }] : [{ from: w.at.at, to: w.at.at + 20, kind: "sure" }];
  if (!w.from) return [{ from: Number.NEGATIVE_INFINITY, to: endOf(w.to), kind: "maybe" }];
  const { from, to } = w;
  const soft = from.about ? [{ from: startOf(from), to: from.at + from.about, kind: "maybe" as const }] : [];
  const sure = from.at + (from.about ?? 0);
  if (!to) return [...soft, { from: sure, to: midnight(sure) + DAY, kind: "open" }];
  if (from.day || to.day) return [{ from: startOf(from), to: endOf(to), kind: "maybe" }];
  const end = Math.max(sure, startOf(to));
  return [...soft, ...(end > sure ? [{ from: sure, to: end, kind: "sure" as const }] : []), ...(to.about ? [{ from: end, to: endOf(to), kind: "maybe" as const }] : [])];
}

const DOW = "일월화수목금토";
const dow = (at: number) => (Math.floor(at / DAY) + 4) % 7;

function dayName(at: number, now: number): string {
  const near = ["어제", "오늘", "내일", "모레"][midnight(at) / DAY - midnight(now) / DAY + 1];
  const d = new Date(at * 60_000);
  return near ?? `${d.getUTCMonth() + 1}/${d.getUTCDate()}(${DOW[dow(at)]})`;
}
function clock(at: number, half = true): string {
  const min = at - midnight(at);
  const h = Math.floor(min / 60);
  return `${half ? (h < 12 ? "오전 " : "오후 ") : ""}${h === 0 ? 0 : h % 12 || 12}시${min % 60 === 0 ? "" : ` ${min % 60}분`}`;
}
function range(a: number, b: number, now: number): string {
  const sameDay = midnight(a) === midnight(b);
  const sameHalf = sameDay && a - midnight(a) < 720 === b - midnight(b) < 720;
  return `${dayName(a, now)} ${clock(a)}~${sameDay ? "" : `${dayName(b, now)} `}${clock(b, !sameHalf)}`;
}
const edgeName = (e: Edge, now: number) => (e.day ? dayName(e.at, now) : `${dayName(e.at, now)} ${clock(e.at)}`) + (e.about ? "쯤" : "");

/** In the user's words: "오늘 오후 3시쯤", "내일 오후 3시부터, 끝은 몰라", "오늘 오후 7시까지". */
export function whenLabel(w: When, now: number): string {
  if ("at" in w) {
    const { at } = w;
    if (at.day) return at.about && at.about > DAY ? `${dayName(startOf(at), now)}~${dayName(at.at + at.about, now)} 사이` : at.about ? edgeName(at, now) : `${dayName(at.at, now)} 중`;
    return at.about && at.about > HALF ? `${range(startOf(at), Math.min(endOf(at), midnight(at.at) + DAY - 1), now)} 사이` : edgeName(at, now);
  }
  if (!w.from) return `${edgeName(w.to, now)}까지`;
  if (!w.to) return `${edgeName(w.from, now)}부터, 끝은 몰라`;
  if (w.from.day || w.to.day) return `${edgeName(w.from, now)}~${edgeName(w.to, now)}`;
  return w.from.about && !w.to.about ? `${edgeName(w.from, now)}~${midnight(w.from.at) === midnight(w.to.at) ? clock(w.to.at) : edgeName(w.to, now)}` : range(w.from.at, w.to.at, now) + (w.to.about ? "쯤" : "");
}

/**
 * When to speak up, once. Before it can begin (half an hour ahead of an exact time, at the earliest an approximate one can
 * be); two hours before a limit, or the evening before one that falls in the morning; at 10 for a whole day.
 */
export function nudgeAt(w: When): number {
  const morning = (at: number) => midnight(at) + 10 * 60;
  if ("at" in w || w.from) {
    const e = "at" in w ? w.at : (w.from as Edge);
    return e.day ? morning(startOf(e)) : Math.min(startOf(e), e.at - HALF);
  }
  if (w.to.day) return morning(w.to.at);
  const ahead = startOf(w.to) - 120;
  return ahead < morning(w.to.at) ? midnight(w.to.at) - 3 * 60 : ahead;
}

/** The same thing on another day: as many days later as takes its start to the day after now's. */
export function toTomorrow(w: When, now: number): When {
  const first = "at" in w ? w.at : (w.from ?? w.to);
  const by = midnight(now) + DAY - midnight(first.at);
  const move = (e: Edge): Edge => ({ ...e, at: e.at + by });
  return "at" in w ? { at: move(w.at) } : w.from ? { from: move(w.from), ...(w.to ? { to: move(w.to) } : {}) } : { to: move(w.to) };
}

const UNKNOWN = "(?:모름|몰라\\S*|모르겠\\S*|모르지만|미정)";
const OPEN = new RegExp(`(?:인데|은데|는데)?[,\\s]*(?:언제\\s*(?:까지|끝)\\S*(?:\\s+(?:있|할|걸)\\S*)?|끝(?:\\S*\\s+)?(?:시간\\S*\\s+|시각\\S*\\s+)?(?:언제\\S*\\s+)?)\\s*${UNKNOWN}`);
const PARTS: Record<string, [lo: number, hi: number]> = { 새벽: [0, 360], 아침: [420, 600], 오전: [540, 720], 점심: [690, 810], 오후: [720, 1080], 저녁: [1080, 1260], 밤: [1260, 1440] };
const PART = "새벽|아침|오전|점심|오후|저녁|밤";
const MOMENT = new RegExp(
  "(?<pre>대충|대략|약|한)?\\s*" +
    "(?<day>어제|오늘|내일모레|내일|모레|글피|(?:(?<week>이번|다다음|다음)\\s*주\\s*)?(?<dow>[일월화수목금토])요일|(?<whole>이번|다음)\\s*주(?!말|\\s*주말)|(?:(?<weekend>이번|다음)\\s*주\\s*)?주말|(?:(?<y>\\d{4})-(?<m1>\\d{1,2})-(?<d1>\\d{1,2})|(?<![\\d/])(?<m2>\\d{1,2})/(?<d2>\\d{1,2})(?![\\d/])|(?<m3>\\d{1,2})월\\s*(?<d3>\\d{1,2})일|(?<!\\d)(?<d4>\\d{1,2})일(?!\\s*(?:동안|간|치|차)))(?:\\s*\\([일월화수목금토]\\))?)?" +
    "(?:에)?\\s*(?<pre2>대충|대략|약|한)?\\s*" +
    `(?:(?:(?<half>${PART}|낮)\\s*)?(?<!\\d)(?<h>\\d{1,2})(?:시(?!간)(?:\\s*(?<thirty>반)|\\s*(?<min>\\d{1,2})분)?|:(?<colon>\\d{2}))|(?<part>${PART})(?=에|쯤|까지|부터|전|\\s|$))?` +
    "\\s*(?<about>쯤|경|즈음|정도)?(?:에(?!서))?\\s*(?<rel>부터|까지(?:는|만)?|전까지|전에|안에|이내에?|중에?|~|-(?=\\s*\\d))?",
  "g",
);

type Moment = { start: number; end: number; day?: number; span?: "week" | "weekend"; min?: number; part?: [number, number]; fixed?: boolean; about: boolean; rel?: "from" | "to" };

function moments(text: string, now: number): Moment[] {
  const today = midnight(now);
  const out: Moment[] = [];
  for (const m of text.matchAll(MOMENT)) {
    const g = m.groups as Record<string, string | undefined>;
    if (g["day"] === undefined && g["h"] === undefined && g["part"] === undefined) continue;
    const after = text.slice(m.index + m[0].length);
    // "저녁 먹기" is a meal: a part of the day alone is a time with a particle, or after a day.
    const meal = g["part"] !== undefined && g["about"] === undefined && g["rel"] === undefined && !/에\s*$/.test(m[0]) && (g["day"] === undefined || /^\s*(?:먹|밥|식사|약속|메뉴)/.test(after));
    if (meal && g["day"] === undefined) continue;
    const skip = m[0].length - m[0].trimStart().length;
    const cut = meal ? m[0].lastIndexOf(g["part"] as string) : m[0].length;
    const one: Moment = { start: m.index + skip, end: m.index + cut, about: [g["pre"], g["pre2"], g["about"]].some((x) => x !== undefined) };
    const rel = g["rel"];
    if (rel !== undefined && !rel.startsWith("중")) one.rel = /^(?:부터|~|-)/.test(rel) ? "from" : "to";
    const day = g["day"];
    if (day !== undefined) {
      const monday = today - ((dow(today) + 6) % 7) * DAY;
      const ahead = { 어제: -1, 오늘: 0, 내일: 1, 내일모레: 2, 모레: 2, 글피: 3 }[day];
      const [mo, d] = [g["m1"] ?? g["m2"] ?? g["m3"], g["d1"] ?? g["d2"] ?? g["d3"] ?? g["d4"]];
      if (ahead !== undefined) one.day = today + ahead * DAY;
      else if (g["dow"] !== undefined) {
        const at = monday + ((DOW.indexOf(g["dow"]) + 6) % 7) * DAY;
        const week = { 이번: 0, 다음: 1, 다다음: 2 }[g["week"] ?? ""];
        one.day = week === undefined ? (at < today ? at + 7 * DAY : at) : at + week * 7 * DAY;
      } else if (d !== undefined) {
        const t = new Date(now * 60_000);
        const at = (y: number, month: number) => {
          const x = new Date(Date.UTC(y, month, Number(d)));
          return x.getUTCDate() === Number(d) ? x.getTime() / 60_000 : undefined;
        };
        const y = g["y"] === undefined ? t.getUTCFullYear() : Number(g["y"]);
        const month = mo === undefined ? t.getUTCMonth() : Number(mo) - 1;
        if (month > 11 || Number(d) < 1) continue;
        const first = at(y, month);
        // A date gone by means the next one: "1/3" in December, "3일" on the 27th.
        const found = first !== undefined && (first >= today || g["y"] !== undefined) ? first : mo === undefined ? at(y, month + 1) : at(y + 1, month);
        if (found === undefined) continue;
        one.day = found;
      } else {
        const next = (g["whole"] ?? g["weekend"]) === "다음" ? 7 * DAY : 0;
        one.span = g["whole"] !== undefined ? "week" : "weekend";
        one.day = monday + next + (one.span === "week" ? 0 : 5 * DAY);
      }
    }
    if (g["h"] !== undefined) {
      const h = Number(g["h"]);
      const min = g["thirty"] ? 30 : Number(g["min"] ?? g["colon"] ?? 0);
      if (h > 24 || min > 59) continue;
      const half = g["half"];
      one.fixed = half !== undefined || h > 12 || h === 0 || (g["colon"] !== undefined && g["h"].length === 2);
      const pm = half === "오후" || half === "저녁" || half === "점심" || (half === "낮" && h < 6);
      const late = half === "밤" && (h === 12 || h < 6);
      // No half given: 1 to 7 is the afternoon, 8 to 12 the morning up to noon.
      const hour = late ? (h % 12) + 24 : half === "밤" || (pm && h < 12) ? (h < 12 ? h + 12 : h) : half === "오전" || half === "새벽" || half === "아침" ? h % 12 : !one.fixed && h < 8 ? h + 12 : h;
      one.min = hour * 60 + min;
    } else if (g["part"] !== undefined && !meal) one.part = PARTS[g["part"]] as [number, number];
    out.push(one);
  }
  return out;
}

/**
 * Reads the time out of a line the user typed ("내일 대충 3시쯤 병원"), as loosely as they said it, and leaves the rest as
 * the title. No time in it: only the title. The to-do window shows the reading while it is typed, so a wrong one is seen
 * before it is kept.
 */
export function readWhen(text: string, nowMs: number): { when?: When; title: string } {
  const now = wall(nowMs);
  // "3~5시": the first number is an hour too.
  let line = text.replace(/(?<![\d/:.-])(\d{1,2})\s*[~-]\s*(?=\d{1,2}시(?!간))/g, "$1시~");
  const open = OPEN.exec(line);
  if (open) line = `${line.slice(0, open.index)} ${line.slice(open.index + open[0].length)}`;
  let found = moments(line, now);
  const used: Moment[] = [];
  let first = found[0];
  if (first === undefined) return { title: text.trim() };
  used.push(first);
  found = found.slice(1);
  // "내일 병원 3시": the day and the hour stand apart.
  if (first.min === undefined && first.part === undefined && first.rel === undefined && first.span === undefined && found[0] !== undefined && found[0].day === undefined) {
    used.push(found[0]);
    first = { ...found[0], day: first.day as number, about: first.about || found[0].about };
    found = found.slice(1);
  }
  const second = first.rel !== "to" && found[0] !== undefined && (first.rel === "from" || found[0].rel === "to") ? found[0] : undefined;
  if (second) used.push(second);

  const edge = (m: Moment, day: number, side: "from" | "to" | "at"): Edge => {
    const soft = m.about ? { about: HALF } : {};
    if (m.min !== undefined) return { at: day + m.min, ...soft };
    if (m.part) {
      const [lo, hi] = m.part;
      return side === "at" ? { at: day + (lo + hi) / 2, about: (hi - lo) / 2 } : { at: day + (side === "from" ? lo : Math.min(hi, DAY - 1)), about: HALF };
    }
    const last = side === "to" && m.span ? (m.span === "week" ? 6 : 1) : 0;
    return { at: day + last * DAY, day: true, ...(m.about ? { about: DAY } : {}) };
  };
  let day = first.day ?? midnight(now);
  // Gone by already today: the evening one if no half was said, else tomorrow's.
  const lasting = open !== null || (first.rel === "from" && second === undefined);
  const slack = first.about ? HALF : 0;
  const gone = (min: number) => midnight(now) === day && day + min + slack < now;
  if (first.min !== undefined && !lasting && gone(first.min)) {
    if (first.fixed !== true && first.min < 720 && !gone(first.min + 720)) first = { ...first, min: first.min + 720 };
    else if (first.day === undefined) day += DAY;
  } else if (first.part && first.day === undefined && !lasting && gone(first.part[1])) day += DAY;

  let when: When;
  if (second) {
    const from = edge(first, day, "from");
    let to = edge(second, second.day ?? day, "to");
    if (second.min !== undefined && second.fixed !== true && first.min !== undefined && second.day === undefined) {
      // "오전 3시~5시" keeps the morning, "9시~6시" ends in the evening.
      const early = second.min % 720;
      const start = first.min;
      const at = [early, early + 720].find((x) => x > start) ?? early + DAY;
      to = { ...to, at: day + at };
    } else if (second.day === undefined && to.at < from.at) to = { ...to, at: to.at + DAY };
    when = endOf(to) >= from.at ? { from, to } : { from };
  } else if (first.span && first.rel !== "from") {
    const week = first.span === "week";
    // This week is a limit; next week is "some time in it", as is a weekend.
    when = first.rel === "to" || (week && day <= now) ? { to: edge(first, day, "to") } : week ? { at: { at: day + 3 * DAY, day: true, about: 3 * DAY } } : { from: { at: day, day: true }, to: { at: day + DAY, day: true } };
  } else when = first.rel === "to" ? { to: edge(first, day, "to") } : lasting ? { from: edge(first, day, "from") } : { at: edge(first, day, "at") };

  let title = line;
  for (const m of [...used].sort((a, b) => b.start - a.start)) title = `${title.slice(0, m.start)} ${title.slice(m.end)}`;
  title = title.replace(/\s+/g, " ").trim().replace(/^(?:(?:인데|은데|는데|이고|에는|에|은|는|,)\s+)+/, "").replace(/[\s,]+$/, "").replace(/^,\s*/, "");
  return { when, title };
}
