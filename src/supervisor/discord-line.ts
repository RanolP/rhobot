import type { DiscordFrame } from "./discord-gateway.ts";

/** A frame as the child gets it: it answers { type: "stored", n } once it has it on disk. */
export type NumberedFrame = DiscordFrame & { n: number };
/** A child that takes frames. send: false when it is gone. stores: whether it answers at all; a version from before did not, so there sending has to do. */
type Taker = { send: (frame: NumberedFrame) => boolean; stores: boolean };
/** session: the gateway session the frame came in, seq: its place there. frame: absent while its interaction is being acknowledged. */
type Held = { n: number; session: string | undefined; seq: number; frame?: DiscordFrame };

/**
 * Gateway dispatches on their way to rhobot. Each is held until a child says it has it on disk; one whose child is gone
 * before that goes to the next child, which knows by its id one that was kept after all. What is held is also what Discord
 * must replay should this process die: position() stays before it.
 */
export class DiscordLine {
  #held: Held[] = [];
  #next = 1;
  #taker: Taker | undefined;
  readonly #moved: () => void;

  /** moved: called when position() may have advanced. */
  constructor(moved: () => void) {
    this.#moved = moved;
  }

  /** Takes a place in the line as the dispatch comes in; the frame follows with the call it returns. */
  hold(session: string | undefined, seq: number): (frame: DiscordFrame) => void {
    const held: Held = { n: this.#next++, session, seq };
    this.#held.push(held);
    return (frame) => {
      held.frame = frame;
      this.#hand(held);
    };
  }

  /** From now on this child takes the frames, the held ones first. */
  open(taker: Taker): void {
    this.#taker = taker;
    for (const held of [...this.#held]) this.#hand(held);
  }

  /** This child takes no more, or is gone. */
  close(taker: Taker): void {
    if (this.#taker === taker) this.#taker = undefined;
  }

  /** A child has frame n on disk. */
  stored(n: number): void {
    const left = this.#held.filter((held) => held.n !== n);
    if (left.length === this.#held.length) return;
    this.#held = left;
    this.#moved();
  }

  /** Up to where Discord need not replay a session of which latest came last. */
  position(session: string, latest: number | null): number | null {
    const first = this.#held.find((held) => held.session === session);
    return first === undefined ? latest : first.seq - 1;
  }

  #hand(held: Held): void {
    if (this.#taker === undefined || held.frame === undefined) return;
    if (this.#taker.send({ ...held.frame, n: held.n }) && !this.#taker.stores) this.stored(held.n);
  }
}
