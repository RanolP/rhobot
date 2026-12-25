/**
 * When a turn died on the plan's usage limit, the time to bring it back: the reset the error names (Claude Code's
 * "usage limit reached|<epoch>"), else the latest reset of a window the budget saw exhausted, else a short retry.
 * undefined when the error is not a usage limit, so other failures are never retried.
 */
const LIMIT = /usage limit|limit reached|hit your (?:[\w-]+ ){0,3}limit|rate[ _-]?limit|\b429\b|quota/i;
const AFTER_RESET_MS = 2 * 60_000;
const UNKNOWN_RESET_MS = 30 * 60_000;
const MAX_WAIT_MS = 8 * 86_400_000;

/** The resume notice's lead, also how a failed resume is recognized (its request carries this text). */
export const RESUME_LEAD = "사용 한도에 걸려 끊긴 턴을 리셋 뒤 다시 깨웠다";
/** Marks a resume that waits on Claude's own plan, so it can run early when that plan's use drops before the reset. */
export const PLAN_WAIT = "[Claude 플랜 한도]";
/** Below this in every window the plan counts as lifted: a turn can be refused while the reading still shows 99%. */
const LIFTED_PERCENT = 95;

/** Whether the plan's windows, as just read, allow turns again (the user can reset the week early). No reading says nothing. */
export function planLifted(windows: readonly { percent: number; status?: string }[]): boolean {
  return windows.length > 0 && windows.every((w) => w.percent < LIFTED_PERCENT && (w.status === undefined || w.status === "allowed" || w.status === "allowed_warning"));
}

/** Whether a thread already has a resume waiting: it covers every turn the same limit cuts, instead of all of them waking at once. */
export function resumeWaiting(schedules: readonly { text: string; next: string | null }[]): boolean {
  return schedules.some((s) => s.next !== null && s.text.includes(RESUME_LEAD));
}

/** Resumes after which a limit that still holds is left to the user: a limit with no known reset (e.g. Gemini's) could loop forever. */
export const MAX_RESUMES = 3;

/**
 * A failed turn's request seen as a resume chain: how many resumes it already went through (each failed resume nested the
 * previous request inside its own text) and the original request under them, so the next notice does not nest again.
 */
export function resumeChain(request: string): { attempt: number; original: string } {
  // A resume names its number ("(재시도 n/3)"); an older notice without it counts by how deep it nested.
  const nested = request.split(RESUME_LEAD).length - 1;
  const numbered = Number(new RegExp(`${RESUME_LEAD}\\(재시도 (\\d+)/\\d+\\)`).exec(request)?.[1] ?? 0);
  const attempt = Math.max(nested, numbered);
  if (attempt === 0) return { attempt, original: request };
  const tail = request.slice(request.lastIndexOf(RESUME_LEAD));
  const original = /끊긴 요청: ([\s\S]*?)\. recall로 그 요청과/.exec(tail)?.[1] ?? tail;
  return { attempt, original };
}

/** The wait before resume number attempt+1 when the reset is unknown: doubles each time. */
export function unknownResetWait(attempt: number): number {
  return UNKNOWN_RESET_MS * 2 ** attempt;
}

/**
 * A Gemini app turn cut by a transient upstream failure (502/503/504: a stalled stream, an unavailable upstream) comes back
 * shortly, at most MAX_TRANSIENT_RETRIES times (1 min, then 4 min); any other failure, or one past that, is undefined.
 */
const TRANSIENT = /^Gemini app 50[234]\b/;
export const MAX_TRANSIENT_RETRIES = 2;
export function transientRetryAt(error: unknown, now: number, attempt = 0): number | undefined {
  const message = error instanceof Error ? error.message : String(error);
  if (!TRANSIENT.test(message) || attempt >= MAX_TRANSIENT_RETRIES) return undefined;
  return now + 60_000 * 4 ** attempt;
}

/**
 * A transient failure that outlasted its retries: the model keeps failing (a Gemini outage of hours), and every new event
 * would start its own retry chain on it and be dropped the same way. The model is set aside for TRANSIENT_ASIDE_MS and the
 * thread moves to another agent, as a refused model does. A downgrade rejection (the app served another model than the one
 * asked for) is no stalled stream: retries minutes later were rejected the same way, so it counts as exhausted at once.
 */
export const TRANSIENT_ASIDE_MS = 2 * 3_600_000;
const DOWNGRADED = /MODEL_DOWNGRADE_REJECTED/;
export function transientExhausted(error: unknown, attempt: number): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return TRANSIENT.test(message) && (attempt >= MAX_TRANSIENT_RETRIES || DOWNGRADED.test(message));
}

/**
 * A turn refused because its model is not offered to this account (Codex on a ChatGPT plan answering "The 'x' model is not
 * supported when using Codex with a ChatGPT account", an unknown model id): not a limit that resets, and retrying the same
 * model fails the same way, so the model is set aside for UNSUPPORTED_MS and the thread moves to another agent.
 */
const UNSUPPORTED = /model is not supported|model_not_found|model[^.]{0,40} does not exist|unknown model|invalid model/i;
export const UNSUPPORTED_MS = 24 * 3_600_000;
export function modelUnsupported(error: unknown): boolean {
  return UNSUPPORTED.test(error instanceof Error ? error.message : String(error));
}

export function limitResumeAt(error: unknown, windows: readonly { type?: string; percent: number; resetsAt?: string; status?: string }[], now: number, attempt = 0): number | undefined {
  const message = error instanceof Error ? error.message : String(error);
  if (!LIMIT.test(message)) return undefined;
  // "You've hit your weekly limit" names the window that refused, even when its last reading is still under 100%.
  const refusing = /\bweekly limit/i.test(message) ? "seven_day" : /\bsession limit/i.test(message) ? "five_hour" : undefined;
  const named = /\|(\d{10,13})\b/.exec(message)?.[1];
  const candidates: number[] = [];
  if (named !== undefined) candidates.push(named.length === 13 ? Number(named) : Number(named) * 1000);
  // The budget's windows are Claude's plan; a Gemini app limit says nothing about them.
  else if (!/^Gemini app\b/.test(message))
    for (const w of windows) {
      const reset = w.resetsAt === undefined ? NaN : Date.parse(w.resetsAt);
      if (Number.isFinite(reset) && reset > now && ((refusing !== undefined && w.type === refusing) || w.percent >= 100 || (w.status !== undefined && w.status !== "allowed" && w.status !== "allowed_warning"))) candidates.push(reset);
    }
  const reset = candidates.length > 0 ? Math.max(...candidates) : undefined;
  if (reset === undefined || reset <= now) return now + unknownResetWait(attempt);
  return Math.min(reset, now + MAX_WAIT_MS) + AFTER_RESET_MS;
}
