/**
 * When a turn died on the plan's usage limit, the time to bring it back: the reset the error names (Claude Code's
 * "usage limit reached|<epoch>"), else the latest reset of a window the budget saw exhausted, else a short retry.
 * undefined when the error is not a usage limit, so other failures are never retried.
 */
const LIMIT = /usage limit|limit reached|hit your limit|rate[ _-]?limit|\b429\b|quota/i;
const AFTER_RESET_MS = 2 * 60_000;
const UNKNOWN_RESET_MS = 30 * 60_000;
const MAX_WAIT_MS = 8 * 86_400_000;

export function limitResumeAt(error: unknown, windows: readonly { percent: number; resetsAt?: string; status?: string }[], now: number): number | undefined {
  const message = error instanceof Error ? error.message : String(error);
  if (!LIMIT.test(message)) return undefined;
  const named = /\|(\d{10,13})\b/.exec(message)?.[1];
  const candidates: number[] = [];
  if (named !== undefined) candidates.push(named.length === 13 ? Number(named) : Number(named) * 1000);
  // The budget's windows are Claude's plan; a Gemini app limit says nothing about them.
  else if (!/^Gemini app\b/.test(message))
    for (const w of windows) {
      const reset = w.resetsAt === undefined ? NaN : Date.parse(w.resetsAt);
      if (Number.isFinite(reset) && reset > now && (w.percent >= 100 || (w.status !== undefined && w.status !== "allowed" && w.status !== "allowed_warning"))) candidates.push(reset);
    }
  const reset = candidates.length > 0 ? Math.max(...candidates) : undefined;
  if (reset === undefined || reset <= now) return now + UNKNOWN_RESET_MS;
  return Math.min(reset, now + MAX_WAIT_MS) + AFTER_RESET_MS;
}
