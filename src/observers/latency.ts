import { monitorEventLoopDelay } from "node:perf_hooks";

/**
 * How long the panel's answers take, watched by rhobot itself so the user is not the one to notice: when the 99th percentile
 * goes over its limit, slow() is told, with the slowest answers.
 */
export const RESPONSE_LIMIT_MS = 1_000;
/** One thread does everything: while it is held, no answer even starts, which no answer's own time shows. */
export const HELD_LIMIT_MS = 500;
/** Fewer answers than this say nothing of a 99th percentile yet. */
const ENOUGH = 50;
const KEEP_MS = 3_600_000;
const KEEP = 2_000;
const CHECK_MS = 5 * 60_000;

/** Only what rhobot answers from its own data: mail, Amp, link titles and the like wait on others. */
const OWN = /^\/api\/(?:sidebar|work|notes?|tools|bookmarks|threads\/[\w-]+\/view)$/;

export const p99 = (ms: readonly number[]): number => [...ms].sort((a, b) => a - b)[Math.ceil(ms.length * 0.99) - 1] ?? 0;

export class Latency {
  #answers: { at: number; path: string; ms: number }[] = [];
  #timer: ReturnType<typeof setInterval> | undefined;
  readonly #held = monitorEventLoopDelay({ resolution: 20 });
  readonly #slow: (kind: "answers" | "held", text: string) => void;
  readonly #now: () => number;

  constructor(options: { slow: (kind: "answers" | "held", text: string) => void; now?: () => number }) {
    this.#slow = options.slow;
    this.#now = options.now ?? Date.now;
  }

  answered(path: string, ms: number): void {
    if (!OWN.test(path)) return;
    this.#answers.push({ at: this.#now(), path, ms });
    if (this.#answers.length > KEEP) this.#answers.shift();
  }

  /** heldMs: the 99th percentile of how long the thread was held since the last check. */
  check(heldMs: number): void {
    if (heldMs > HELD_LIMIT_MS) this.#slow("held", `rhobot's one thread was held ${Math.round(heldMs)}ms at the 99th percentile of the last ${CHECK_MS / 60_000} minutes (limit ${HELD_LIMIT_MS}ms)`);
    this.#answers = this.#answers.filter((a) => this.#now() - a.at < KEEP_MS);
    if (this.#answers.length < ENOUGH) return;
    const at = p99(this.#answers.map((a) => a.ms));
    if (at <= RESPONSE_LIMIT_MS) return;
    const slowest = [...this.#answers].sort((a, b) => b.ms - a.ms).slice(0, 3).map((a) => `${a.path} ${Math.round(a.ms)}ms`);
    this.#slow("answers", `panel answers p99 ${Math.round(at)}ms of ${this.#answers.length} (limit ${RESPONSE_LIMIT_MS}ms); slowest: ${slowest.join(", ")}`);
    // Told once: what comes next is judged by itself.
    this.#answers = [];
  }

  start(): void {
    this.#held.enable();
    this.#timer = setInterval(() => {
      const held = this.#held.percentile(99) / 1e6;
      this.#held.reset();
      this.check(held);
    }, CHECK_MS);
    this.#timer.unref();
  }

  stop(): void {
    clearInterval(this.#timer);
    this.#held.disable();
  }
}
