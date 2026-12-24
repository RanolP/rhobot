/** The follower calendar: what each day's count found, and a month of it. Shared by the server and the page. */

/** An account that came, went or changed its handle (from: the old one). followers: as the site writes it; gone: the account itself is no more. */
export type Follower = { handle: string; name: string; avatar?: string; followers?: string; from?: string; gone?: true };
export type Tally = { count: number; added?: Follower[]; removed?: Follower[]; renamed?: Follower[] };
/** One count (followers/days/<date>.json in the data dir). since: the count it is compared with; note: what could not be read. */
export type FollowerDay = { date: string; since?: string; x?: Tally; bluesky?: Tally; note?: string };
export const NETWORKS = [["x", "X"], ["bluesky", "Bluesky"]] as const;

const isDay = (v: unknown): v is FollowerDay => typeof v === "object" && v !== null && /^\d{4}-\d{2}-\d{2}$/.test(String((v as FollowerDay).date));

/** The days read from their files (<date>.json), oldest first; a file that does not read as a day says so in its own cell. */
export function readDays(files: readonly { name: string; text: string }[]): FollowerDay[] {
  return files.map(({ name, text }): FollowerDay => {
    try {
      const v = JSON.parse(text) as unknown;
      if (isDay(v)) return v;
    } catch {
      // Said below, as for JSON that is no day.
    }
    return { date: name.replace(/\.json$/, ""), note: "이날 기록 파일을 읽지 못했어." };
  }).sort((a, b) => a.date.localeCompare(b.date));
}

const DAY_MS = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Today's date in KST. */
export const kstToday = (now: number) => iso(now + 9 * 3_600_000);

/** A month ("2026-12") moved by n months. */
export function shiftMonth(month: string, n: number): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
}

/** A month as whole weeks Mon–Sun, each day with its count; out marks the days of the months beside it. The sums are the month's own X changes. */
export function followerMonth(days: readonly FollowerDay[], month: string): { title: string; plus: number; minus: number; cells: { date: string; day: number; out: boolean; found?: FollowerDay }[] } {
  const by = new Map(days.map((d) => [d.date, d]));
  const first = Date.parse(`${month}-01`);
  const next = Date.parse(`${shiftMonth(month, 1)}-01`);
  const start = first - ((new Date(first).getUTCDay() + 6) % 7) * DAY_MS;
  const weeks = Math.ceil((next - start) / DAY_MS / 7);
  const own = days.filter((d) => d.date.startsWith(month));
  const sum = (k: "added" | "removed") => own.reduce((n, d) => n + (d.x?.[k]?.length ?? 0), 0);
  return {
    title: `${month.slice(0, 4)}년 ${Number(month.slice(5))}월`,
    plus: sum("added"),
    minus: sum("removed"),
    cells: Array.from({ length: weeks * 7 }, (_, i) => {
      const ms = start + i * DAY_MS;
      const found = by.get(iso(ms));
      return { date: iso(ms), day: new Date(ms).getUTCDate(), out: ms < first || ms >= next, ...(found ? { found } : {}) };
    }),
  };
}
