/**
 * The budget line: a short "[budget] ..." note appended to an event prompt so the agent can plan around how full its context is
 * and how much of the plan's rate limits (5-hour, 7-day) is used. It is added only when one of the shares crosses into another
 * band since the last line that session saw, so it costs nothing most turns and never touches the system prompt (prompt cache).
 * Memory only: after a restart the next crossing (or the first non-zero band) shows it again.
 */

/** What the SDK's rate_limit_event carries (SDKRateLimitInfo), reduced to what the line needs. */
export type RateLimitInfo = { status?: string; rateLimitType?: string; utilization?: number; resetsAt?: number };

export const BANDS = [50, 75, 90] as const;

/** The band of a percentage: 0 below the first, otherwise the highest band reached. */
export const bandOf = (percent: number): number => BANDS.filter((b) => percent >= b).at(-1) ?? 0;

/** utilization may come as a share (0-1) or a percentage (0-100); a value above 1 is read as a percentage. */
const toPercent = (value: number): number => (value <= 1 ? value * 100 : value);

/** resetsAt may come in seconds or milliseconds since the epoch. */
const toMillis = (value: number): number => (value < 1e12 ? value * 1000 : value);

const LABELS: Record<string, string> = { five_hour: "5h", seven_day: "7d", seven_day_opus: "7d-opus", seven_day_sonnet: "7d-sonnet" };

export function createBudget(options: { timeZone?: string; now?: () => number } = {}) {
  const limits = new Map<string, { percent: number; resetsAt?: number; status?: string }>();
  const seen = new Map<string, Map<string, number>>(); // session key -> the band of each share in the last line shown
  const clock = (ms: number): string => {
    const at = new Date(ms);
    const sameDay = new Date(options.now?.() ?? Date.now()).toLocaleDateString("en-CA", { timeZone: options.timeZone ?? "Asia/Seoul" }) === at.toLocaleDateString("en-CA", { timeZone: options.timeZone ?? "Asia/Seoul" });
    const time = at.toLocaleTimeString("en-GB", { timeZone: options.timeZone ?? "Asia/Seoul", hour: "2-digit", minute: "2-digit" });
    return sameDay ? time : `${at.toLocaleDateString("en-CA", { timeZone: options.timeZone ?? "Asia/Seoul", month: "2-digit", day: "2-digit" })} ${time}`;
  };
  return {
    /** The last reported use (0-100) of a window (five_hour, seven_day, ...); undefined before the backend reported it. */
    percent(type: string): number | undefined {
      return limits.get(type)?.percent;
    },
    /** Every window as last reported (percent 0-100, resetsAt as ISO), for the self_review_data limits section. Empty until the backend reported one. */
    snapshot(): { type: string; percent: number; resetsAt?: string; status?: string }[] {
      return [...limits.entries()].map(([type, l]) => ({
        type,
        percent: Math.round(l.percent * 10) / 10,
        ...(l.resetsAt === undefined ? {} : { resetsAt: new Date(l.resetsAt).toISOString() }),
        ...(l.status === undefined ? {} : { status: l.status }),
      }));
    },
    /**
     * Pace slack of a window in percentage points: how much less of it is used than the share of the window already elapsed
     * (7d window 40% through and 30% used: 10). Positive means quota would go unused at this pace. undefined without a reset time.
     */
    slack(type: string, windowMs: number): number | undefined {
      const l = limits.get(type);
      if (l?.resetsAt === undefined) return undefined;
      const left = Math.min(Math.max(l.resetsAt - (options.now?.() ?? Date.now()), 0), windowMs);
      return (1 - left / windowMs) * 100 - l.percent;
    },
    /** Records the latest rate-limit window the backend saw. */
    rateLimit(info: RateLimitInfo): void {
      if (typeof info.rateLimitType !== "string" || typeof info.utilization !== "number" || !Number.isFinite(info.utilization)) return;
      limits.set(info.rateLimitType, {
        percent: toPercent(info.utilization),
        ...(typeof info.resetsAt === "number" && Number.isFinite(info.resetsAt) ? { resetsAt: toMillis(info.resetsAt) } : {}),
        ...(typeof info.status === "string" ? { status: info.status } : {}),
      });
    },
    /**
     * The line for this turn of session (any stable key), or undefined when no share changed band since the last line it got.
     * contextRatio: the session's context use after its last turn (0-1), when known.
     */
    line(session: string, contextRatio: number | undefined): string | undefined {
      const parts: { label: string; percent: number; text: string }[] = [];
      if (contextRatio !== undefined && Number.isFinite(contextRatio)) parts.push({ label: "ctx", percent: contextRatio * 100, text: `ctx ${Math.round(contextRatio * 100)}%` });
      for (const [type, limit] of [...limits.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
        const label = LABELS[type] ?? type;
        const extra = [limit.resetsAt === undefined ? "" : `resets ${clock(limit.resetsAt)}`, limit.status === undefined || limit.status === "allowed" ? "" : limit.status].filter((s) => s !== "").join(", ");
        parts.push({ label, percent: limit.percent, text: `${label} ${Math.round(limit.percent)}%${extra === "" ? "" : ` (${extra})`}` });
      }
      // A share not shown before counts as band 0, so a new low share alone adds no line.
      const before = seen.get(session) ?? new Map<string, number>();
      if (parts.every((p) => bandOf(p.percent) === (before.get(p.label) ?? 0))) return undefined;
      seen.set(session, new Map(parts.map((p) => [p.label, bandOf(p.percent)])));
      return `[budget] ${parts.map((p) => p.text).join(" · ")}`;
    },
  };
}

export type Budget = ReturnType<typeof createBudget>;
