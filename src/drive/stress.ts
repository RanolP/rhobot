import type { KeptMap } from "../durable/kept.ts";

/**
 * Failures rhobot lives through without anyone looking: a fallback answers, a retry works, each thread waits for "once more".
 * Each kind of failure (its signature: the message without ids and numbers) builds up stress that fades by half a day at a
 * time; past the limit it wakes one turn (drive.stress) with the evidence. What to fix, and whether to, is that turn's call.
 *
 * The numbers come from replaying the failures of 2026-12-03 to 12-25 (scripts/checks/stress.ts): a refused model wakes on its
 * second refusal, a flaky check on the second thread it blocks, a failure that lost nothing on its third or fourth time.
 */
export const DRIVE_STRESS = "drive.stress";
export const STRESS_LIMIT = 3;
export const STRESS_HALF_MS = 24 * 3_600_000;
/** Work was cut off or blocked (a turn, a deploy), against 1 for a failure that only left a log line. */
const LOST_WORK = 2;
/** The same failure again within this is still the same moment: a burst of retries counts once. */
export const STRESS_BURST_MS = 5 * 60_000;
/** A wake waits this long after the last count, so the other lines of the same failure come along instead of waking again. */
const SETTLE_MS = 60_000;
/** Failures last seen this close to the loudest one are shown with it and are let go with it. */
const TOGETHER_MS = 2 * 60_000;
/** The same signature wakes again only after this, doubling each time (a wake that fixed nothing must not come back daily). */
export const STRESS_AGAIN_MS = 24 * 3_600_000;
const AGAIN_MAX_MS = 14 * 86_400_000;
/** All signatures together: at most one wake an hour and this many a day, whatever breaks. */
const GAP_MS = 3_600_000;
export const STRESS_DAILY = 3;
/** A thread that keeps breaking its own deploy is one failure; the same one in another thread is a second. */
const THREAD_MS = 24 * 3_600_000;
const SAMPLES = 5;

export type StressEntry = {
  level: number;
  /** The last counted time, and the last time seen at all (inside a burst too). */
  at: number;
  seenAt: number;
  firstAt: number;
  /** Counted times (bursts once) since the first. */
  times: number;
  samples: { at: number; text: string }[];
  threads: { id: string; at: number }[];
  /** Crossed the limit and not raised yet: kept while quiet hours or the quota hold it back, however far the level fades. */
  pending?: boolean;
  wokenAt?: number[];
};

export type StressWake = {
  failures: { what: string; times: number; firstAt: string; lastAt: string; threads?: string[]; samples: { at: string; text: string }[]; wokenBefore?: string[] }[];
};

const FAILURE = /\b(?:failed|failing|failure|error|cannot|could not|timed out|timeout|refused|rejected|unhandled|giving up|not (?:loaded|reloaded|started|removed))\b/i;
/**
 * Not defects: a used-up plan limit resumes by itself, a watched page or a backup that stops working raises its own event, and
 * a thread that went to sleep says in its own words what it waits for (often "deploy.failed").
 */
const EXPECTED = /^(?:watch |backup|stress:|thread \S+ handed off, asleep until )|\bhit your [\w ]*limit\b|\busage limit\b/;
const LOST = /^(?:event \S+ \([\w.]+\) failed|turn of \S+ )/;
/** Stages that say nothing about rhobot being broken: the change itself did not compile, or it raced another deploy. */
const OWN_STAGES: ReadonlySet<string> = new Set(["typecheck", "stale-base", "tree", "interrupted"]);
/** Assertion messages every check shares: the check's name tells them apart. */
const GENERIC = /^(?:$|[{[]|Expected (?:values|"actual")|The (?:expression|input) )/;

/** The message without what differs each time: ids, hashes, home paths, numbers. */
export function stressSignature(text: string): string {
  return text
    .replace(/^event \S+ \([\w.]+\) failed/, "event failed")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]{22}\b/gi, "<id>")
    .replace(/\b[0-9a-f]{7,64}\b/g, "<id>")
    .replace(/(?:file:\/\/)?\/(?:Users|home|private|tmp)\/\S+/g, "<path>")
    .replace(/\d+/g, "N")
    .slice(0, 160);
}

const iso = (ms: number) => new Date(ms).toISOString();

export class Stress {
  readonly #kept: KeptMap<StressEntry>;
  readonly #wakes: KeptMap<number[]>;
  readonly #now: () => number;
  readonly #may: () => boolean;
  readonly #wake: (wake: StressWake) => void;
  readonly #log: (message: string) => void;
  #noting = false;
  #timer: ReturnType<typeof setInterval> | undefined;

  constructor(options: {
    kept: KeptMap<StressEntry>;
    /** The times of past wakes, under "all". */
    wakes: KeptMap<number[]>;
    /** Whether a turn may be woken now (drive on, outside quiet hours, quota left); a held wake is raised once it may. */
    may: () => boolean;
    wake: (wake: StressWake) => void;
    now?: () => number;
    log?: (message: string) => void;
  }) {
    this.#kept = options.kept;
    this.#wakes = options.wakes;
    this.#may = options.may;
    this.#wake = options.wake;
    this.#now = options.now ?? Date.now;
    this.#log = options.log ?? ((message) => console.error(message));
  }

  /** One line of the process log. Most are not failures and cost only the tests here. */
  line(text: string): void {
    // Stack frames and continued messages belong to the line before them.
    if (/^\s/.test(text) || !FAILURE.test(text) || EXPECTED.test(text)) return;
    const thread = /\b(?:turn of|thread) ([0-9a-f]{8})\b/.exec(text)?.[1];
    this.#note(stressSignature(text), text, LOST.test(text) ? LOST_WORK : 1, thread);
  }

  /**
   * A deploy the gate stopped. Only deploys, not self_check: a failing self_check is how a change gets written. The message
   * alone names the failure, so one flaky wait is the same failure in whichever check it hits.
   */
  deployFailed(outcome: { stage?: string; reason?: string; logTail?: string; threadId?: string }): void {
    const stage = outcome.stage ?? "deploy";
    if (OWN_STAGES.has(stage)) return;
    const output = `${outcome.reason ?? ""}\n${outcome.logTail ?? ""}`;
    const message = /\w*Error(?: \[\w+\])?: *([^\n]*)/.exec(output)?.[1]?.trim();
    const check = /check: (.+?) failed/.exec(output)?.[1];
    const what = message === undefined ? (output.trim().split("\n")[0] ?? "") : GENERIC.test(message) ? `${check ?? ""} ${message}` : message;
    this.#note(stressSignature(`deploy ${stage}: ${what}`), `${check === undefined ? "" : `${check}: `}${what}`, LOST_WORK, outcome.threadId);
  }

  /** Answers slower than their limit (src/observers/latency.ts): a percentile is many slow ones already, so one report is enough to wake. */
  slow(kind: string, text: string): void {
    this.#note(`slow: ${kind}`, text, STRESS_LIMIT, undefined);
  }

  #note(signature: string, text: string, weight: number, thread: string | undefined): void {
    // A failing state database logs a failure of its own, which would come straight back here.
    if (this.#noting) return;
    this.#noting = true;
    try {
      const now = this.#now();
      const had = this.#kept.get(signature);
      if (had !== undefined && now - had.seenAt < STRESS_BURST_MS) {
        this.#kept.set(signature, { ...had, seenAt: now });
        return;
      }
      if (thread !== undefined && had?.threads.some((t) => t.id === thread && now - t.at < THREAD_MS)) return;
      const level = (had === undefined ? 0 : had.level * 0.5 ** ((now - had.at) / STRESS_HALF_MS)) + weight;
      const woken = had?.wokenAt ?? [];
      const again = Math.min(STRESS_AGAIN_MS * 2 ** (woken.length - 1), AGAIN_MAX_MS);
      const crossed = level >= STRESS_LIMIT && (woken.length === 0 || now - (woken.at(-1) as number) >= again);
      this.#kept.set(signature, {
        level,
        at: now,
        seenAt: now,
        firstAt: had?.firstAt ?? now,
        times: (had?.times ?? 0) + 1,
        samples: [...(had?.samples ?? []), { at: now, text: text.slice(0, 300) }].slice(-SAMPLES),
        threads: [...(had?.threads ?? []).filter((t) => t.id !== thread), ...(thread === undefined ? [] : [{ id: thread, at: now }])].slice(-SAMPLES),
        ...(crossed || had?.pending === true ? { pending: true } : {}),
        ...(woken.length === 0 ? {} : { wokenAt: woken }),
      });
      this.#log(`stress: ${level.toFixed(1)}/${STRESS_LIMIT} ${signature.slice(0, 80)}`);
    } finally {
      this.#noting = false;
    }
  }

  /** Raises one wake for what crossed the limit, when it may. Returns whether it did. */
  check(): boolean {
    const now = this.#now();
    const all = this.#kept.entries();
    const ready = all.filter(([, e]) => e.pending === true && now - e.at >= SETTLE_MS).sort((a, b) => b[1].level - a[1].level);
    if (ready.length === 0 || !this.#may()) return false;
    const wakes = (this.#wakes.get("all") ?? []).filter((at) => now - at < 86_400_000);
    if (wakes.length >= STRESS_DAILY || wakes.some((at) => now - at < GAP_MS)) return false;
    // Everything that crossed goes in the one wake, with what failed at the same moment (the other lines of one failure).
    const chosen = [...ready, ...all.filter(([, e]) => e.pending !== true && ready.some(([, r]) => Math.abs(r.at - e.at) <= TOGETHER_MS))];
    this.#wakes.set("all", [...wakes, now]);
    // Let go before the turn starts, so a crash loses a wake rather than repeating it.
    for (const [signature, { pending: _, ...e }] of chosen) this.#kept.set(signature, { ...e, level: 0, wokenAt: [...(e.wokenAt ?? []), now].slice(-6) });
    this.#log(`stress: woke for ${chosen.length} kinds: ${chosen.map(([signature]) => signature.slice(0, 80)).join(" | ")}`);
    this.#wake({
      failures: chosen.map(([signature, e]) => ({
        what: signature,
        times: e.times,
        firstAt: iso(e.firstAt),
        lastAt: iso(e.seenAt),
        ...(e.threads.length === 0 ? {} : { threads: e.threads.map((t) => t.id) }),
        samples: e.samples.map((s) => ({ at: iso(s.at), text: s.text })),
        ...(e.wokenAt === undefined ? {} : { wokenBefore: e.wokenAt.map(iso) }),
      })),
    });
    return true;
  }

  start(): void {
    this.#timer = setInterval(() => this.check(), SETTLE_MS);
    this.#timer.unref();
  }

  stop(): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }
}
