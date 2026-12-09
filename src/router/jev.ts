import { readFile } from "node:fs/promises";
import { SECRET_NAMES } from "../config/secrets.ts";
import type { ChoiceAnswer, ChoiceRequest, Router } from "./router.ts";

const QUESTION_ID = "route";
const MAX_OPTIONS = 255;

export type JevRouterOptions = {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** The natural-language routing prompt. */
  instructions: string;
  fetch?: typeof globalThis.fetch;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class JevRouter implements Router {
  readonly #options: JevRouterOptions;

  constructor(options: JevRouterOptions) {
    this.#options = options;
  }

  static async fromSettings(input: {
    settings: { baseUrl: string; model: string };
    promptFile: string;
    secrets: { require(name: string): Promise<string> };
    fetch?: typeof globalThis.fetch;
  }): Promise<JevRouter> {
    return new JevRouter({
      baseUrl: input.settings.baseUrl,
      apiKey: await input.secrets.require(SECRET_NAMES.routerApiKey),
      model: input.settings.model,
      instructions: await readFile(input.promptFile, "utf8"),
      ...(input.fetch ? { fetch: input.fetch } : {}),
    });
  }

  async choose({ state, criteria }: ChoiceRequest): Promise<ChoiceAnswer> {
    const labels = Object.keys(criteria);
    if (labels.length > MAX_OPTIONS) {
      throw new Error(`jev choice allows ${MAX_OPTIONS} options, got ${labels.length}`);
    }
    const url = `${this.#options.baseUrl.replace(/\/+$/, "")}/v1/systemone`;
    const response = await (this.#options.fetch ?? fetch)(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.#options.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        state,
        model: this.#options.model,
        questions: { [QUESTION_ID]: { type: "choice", instructions: this.#options.instructions, criteria } },
      }),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`jev POST ${url} -> ${response.status} ${response.statusText}: ${text}`);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error(`jev POST ${url} returned non-JSON: ${text}`);
    }
    return parseChoice(body, labels);
  }
}

function parseChoice(body: unknown, labels: readonly string[]): ChoiceAnswer {
  const answer = isRecord(body) && isRecord(body.answers) ? body.answers[QUESTION_ID] : undefined;
  if (!isRecord(answer) || answer.type !== "choice" || typeof answer.choice !== "string") {
    throw new Error(`jev response has no choice answer "${QUESTION_ID}": ${JSON.stringify(body)}`);
  }
  if (!labels.includes(answer.choice)) {
    throw new Error(`jev chose "${answer.choice}", not one of: ${labels.join(", ")}`);
  }
  const result: ChoiceAnswer = { choice: answer.choice };
  if (typeof answer.confidence === "number") result.confidence = answer.confidence;
  if (isRecord(answer.probabilities)) {
    result.probabilities = Object.fromEntries(
      Object.entries(answer.probabilities).filter((entry): entry is [string, number] => typeof entry[1] === "number"),
    );
  }
  return result;
}
