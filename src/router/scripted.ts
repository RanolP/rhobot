import type { ChoiceAnswer, ChoiceRequest, Router } from "./router.ts";

/** Test router: answers from a fixed sequence or a function, and records every request it saw. */
export class ScriptedRouter implements Router {
  readonly requests: ChoiceRequest[] = [];
  readonly #script: readonly string[] | ((request: ChoiceRequest) => string);
  #next = 0;

  constructor(script: readonly string[] | ((request: ChoiceRequest) => string)) {
    this.#script = script;
  }

  async choose(request: ChoiceRequest): Promise<ChoiceAnswer> {
    this.requests.push(request);
    if (typeof this.#script === "function") return { choice: this.#script(request) };
    const choice = this.#script[this.#next++];
    if (choice === undefined) throw new Error(`ScriptedRouter exhausted after ${this.#script.length} answers`);
    return { choice };
  }
}
