import type { KeptMap } from "../durable/kept.ts";
import type { Holding } from "../orchestrator/resources.ts";

/** The message a thread keeps rewriting while it works (the steps of its progress tool), where the chat has no draft of its own. */
export type StepMessage = { channel: string; thread: string | null; ts: string; at: number };

/** What the chat does for it; each may fail, and a failure is only logged: the steps are never the answer. */
export type StepCalls = {
  post(channel: string, text: string): Promise<StepMessage>;
  update(message: StepMessage, text: string): Promise<unknown>;
  remove(message: StepMessage): Promise<unknown>;
  log(message: string): void;
};

/**
 * One step message per thread. It is posted at the first progress, updated in place, and leaves when the thread's next
 * message is delivered or its turn ends. The messages are kept, so the process after a restart takes down what a cut turn left.
 */
export class StepMessages {
  readonly #kept: KeptMap<StepMessage>;
  readonly #calls: StepCalls;
  /** Per thread: the text last asked for (a render brings every thread's), the text waiting its turn, and the call under way. */
  readonly #asked = new Map<string, { channel: string; text: string }>();
  readonly #waiting = new Map<string, string>();
  readonly #running = new Map<string, Promise<void>>();

  constructor(kept: KeptMap<StepMessage>, calls: StepCalls) {
    this.#kept = kept;
    this.#calls = calls;
  }

  /** Draws the channel's holdings of the draft resource (state { text }). */
  render(channel: string, holdings: readonly Holding[]): void {
    for (const { holder, state } of holdings) {
      const text = (state as { text?: unknown } | undefined)?.text;
      if (typeof text !== "string" || text.trim() === "" || this.#asked.get(holder)?.text === text) continue;
      this.#asked.set(holder, { channel, text });
      this.#draw(holder, channel, text);
    }
    for (const [holder, asked] of [...this.#asked]) {
      if (asked.channel !== channel || holdings.some((h) => h.holder === holder)) continue;
      this.#asked.delete(holder);
      // Nothing is left to take down when a delivery took it first.
      void this.take(holder).then((m) => (m === undefined ? undefined : this.remove(m)));
    }
  }

  /** The thread's step message, no longer drawn from here on, once no call is changing it. */
  async take(holder: string): Promise<StepMessage | undefined> {
    this.#waiting.delete(holder);
    await this.#running.get(holder);
    const message = this.#kept.get(holder);
    this.#kept.delete(holder);
    return message;
  }

  async remove(message: StepMessage): Promise<void> {
    await this.#calls.remove(message).catch((e: unknown) => this.#failed("removed", e));
  }

  /** At start: takes down what turns cut by the last restart left. */
  sweep(): void {
    for (const [holder, message] of this.#kept.entries()) {
      this.#kept.delete(holder);
      void this.remove(message);
    }
  }

  /** One call at a time per thread; steps that change meanwhile replace the ones waiting. */
  #draw(holder: string, channel: string, text: string): void {
    this.#waiting.set(holder, text);
    if (this.#running.has(holder)) return;
    const run = (async () => {
      for (let next = this.#waiting.get(holder); next !== undefined; next = this.#waiting.get(holder)) {
        this.#waiting.delete(holder);
        const now = this.#kept.get(holder);
        try {
          if (now === undefined) this.#kept.set(holder, await this.#calls.post(channel, next));
          else await this.#calls.update(now, next);
        } catch (e) {
          this.#failed("shown", e);
        }
      }
    })().finally(() => this.#running.delete(holder));
    this.#running.set(holder, run);
  }

  #failed(what: string, e: unknown): void {
    this.#calls.log(`steps not ${what}: ${e instanceof Error ? e.message : String(e)}`);
  }
}
