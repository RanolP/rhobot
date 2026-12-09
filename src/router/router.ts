import type { Event } from "../orchestrator/event.ts";

/** Option label to description, the jev "choice" criteria shape. */
export type Criteria = Readonly<Record<string, string | null>>;

export type ChoiceRequest = { state: Event; criteria: Criteria };

export type ChoiceAnswer = {
  choice: string;
  confidence?: number;
  probabilities?: Record<string, number>;
  /** Why, in a sentence, when the backend gives one; recorded for debugging the routing (src/router/recording.ts). */
  reason?: string;
};

/** jev-shaped single choice question, so jev, Clef-Flash etc. swap behind the same code. */
export interface Router {
  choose(request: ChoiceRequest): Promise<ChoiceAnswer>;
}
