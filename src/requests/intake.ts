import type { Submit } from "../interfaces/interface.ts";
import type { Event, EventInput } from "../orchestrator/event.ts";
import type { Requests } from "./requests.ts";

/** This process takes nothing in any more; the source hands it over again, to the next one. */
export class HandedOver extends Error {
  constructor() {
    super("rhobot is restarting: the next process takes it");
  }
}

/** How the host's own steps end an accepted input. */
export type Keep = {
  /** It goes on to its thread as an event. */
  event(): Event;
  /** The host kept what it needs of the answer, and no thread hears of it. */
  only(): void;
};

/**
 * The one way in for what interfaces hand over: submit() returns once it is on disk, and only then may an interface tell its
 * source. Handed over again, it gets the event of the first time and nothing is done twice. false: an answer to no open request.
 * steps: the host's own, between accepting an input and keeping it.
 */
export function createIntake(
  orchestrator: { known(id: string): Event | undefined; submit(source: string, input: EventInput): Event },
  requests: Pick<Requests, "accept" | "answered" | "unanswered">,
  steps: (source: string, accepted: EventInput, keep: Keep) => unknown = (_source, _accepted, keep) => keep.event(),
): { submit: Submit; close(): void } {
  let closed = false;
  const open = () => {
    if (closed) throw new HandedOver();
  };
  return {
    submit(source, input) {
      open();
      const known = input.id === undefined ? undefined : orchestrator.known(input.id);
      if (known !== undefined) {
        // Cut off between the event and its request, the request would still ask.
        requests.answered(known);
        return known;
      }
      const accepted = requests.accept(input);
      if (accepted === undefined) return false;
      const keeping = <T>(run: () => T): T => {
        try {
          open();
          const kept = run();
          requests.answered(accepted);
          return kept;
        } catch (error) {
          requests.unanswered(accepted);
          throw error;
        }
      };
      return steps(source, accepted, { event: () => keeping(() => orchestrator.submit(source, accepted)), only: () => keeping(() => {}) });
    },
    /** From here on nothing is taken in: the next process has read what this one left, and would not see more. */
    close: () => void (closed = true),
  };
}
