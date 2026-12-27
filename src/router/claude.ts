import type { Options, Query, WarmQuery } from "@anthropic-ai/claude-agent-sdk";
import { sdkEnv } from "../threads/sdk-env.ts";
import type { ChoiceAnswer, ChoiceRequest, Router } from "./router.ts";

export type ClaudeRouterOptions = {
  model: string;
  /** The natural-language routing prompt, used as the system prompt. */
  instructions: string;
  oauthToken: string;
  /**
   * Keep a started Claude Code process parked for the next choice. Spawning one per call was most of a choice's seconds,
   * and every user message waits on a choice. Only for the live routers: a replay's one-off prompt would park a process
   * (about 250 MB) for nothing.
   */
  warm?: boolean;
};

/** Accepts the structured answer {choice} (or a bare label) and returns it only when it is one of the offered labels. */
export function parseClaudeChoice(answer: unknown, labels: readonly string[]): string {
  const choice = typeof answer === "string" ? answer.trim() : typeof answer === "object" && answer !== null && "choice" in answer && typeof answer.choice === "string" ? answer.choice.trim() : undefined;
  if (choice === undefined || !labels.includes(choice)) {
    throw new Error(`claude router answered ${JSON.stringify(answer)}, not one of: ${labels.join(", ")}`);
  }
  return choice;
}

/** Parked processes by model and prompt: a warm process's options are fixed at start, so each pair needs its own. */
const spares = new Map<string, Promise<WarmQuery>>();
/** Distinct model/prompt pairs kept parked; an edited prompt's old spare is closed rather than left holding memory. */
const MAX_SPARES = 2;

/** Started spares not yet used, closed when rhobot exits so each restart (every deploy) does not leave one behind. */
const parked = new Set<WarmQuery>();
process.once("exit", () => {
  for (const w of parked) w.close();
});

function park(key: string, options: Options): void {
  if (spares.has(key)) return;
  while (spares.size >= MAX_SPARES) {
    const [oldest, spare] = spares.entries().next().value as [string, Promise<WarmQuery>];
    spares.delete(oldest);
    void spare.then(
      (w) => {
        parked.delete(w);
        w.close();
      },
      () => {},
    );
  }
  const spare = import("@anthropic-ai/claude-agent-sdk").then(({ startup }) => startup({ options }));
  // A spare that fails to start is dropped; the next choice spawns as before and parks again.
  spare.then(
    (w) => parked.add(w),
    () => spares.get(key) === spare && spares.delete(key),
  );
  spares.set(key, spare);
}

/** The parked process for key, if one started, taken out so no other choice writes to it. */
async function takeSpare(key: string): Promise<WarmQuery | undefined> {
  const spare = spares.get(key);
  if (spare === undefined) return undefined;
  spares.delete(key);
  const warm = await spare.catch(() => undefined);
  if (warm !== undefined) parked.delete(warm);
  return warm;
}

/** Router over the Claude subscription: one Agent SDK query with a json_schema answer naming one of the offered labels. */
export class ClaudeRouter implements Router {
  readonly #options: ClaudeRouterOptions;

  constructor(options: ClaudeRouterOptions) {
    this.#options = options;
  }

  /** The same for every choice, so a process started ahead of time can serve it; the offered labels travel in the prompt. */
  #queryOptions(): Options {
    return {
      model: this.#options.model,
      systemPrompt: { type: "custom", prompt: this.#options.instructions },
      // The structured answer is delivered through an extra turn, so one turn is not enough.
      maxTurns: 3,
      tools: [],
      settingSources: [],
      // reason comes first so the one-line justification is written before the label; it is kept for the route log.
      outputFormat: { type: "json_schema", schema: { type: "object", properties: { reason: { type: "string", description: "한 문장: 왜 이 선택지인지" }, choice: { type: "string", description: "criteria의 키 하나를 그대로" } }, required: ["reason", "choice"], additionalProperties: false } },
      env: sdkEnv(this.#options.oauthToken),
    };
  }

  async choose({ state, criteria }: ChoiceRequest): Promise<ChoiceAnswer> {
    const labels = Object.keys(criteria);
    const prompt = `state:\n${JSON.stringify(state, null, 2)}\n\ncriteria:\n${JSON.stringify(criteria, null, 2)}\n\nchoice는 다음 중 하나를 그대로: ${labels.join(", ")}`;
    const options = this.#queryOptions();
    const { query } = await import("@anthropic-ai/claude-agent-sdk");
    if (!this.#options.warm) return answer(query({ prompt, options }), labels);
    const key = `${this.#options.model}\0${this.#options.instructions}`;
    const warm = await takeSpare(key);
    // Park the next one now, so it is ready by the next choice.
    park(key, options);
    if (warm === undefined) return answer(query({ prompt, options }), labels);
    try {
      return await answer(warm.query(prompt), labels);
    } catch (error) {
      // A parked process can die while it waits; only then is the choice asked again on a fresh one.
      if (error instanceof ChoiceError) throw error;
      return answer(query({ prompt, options }), labels);
    }
  }
}

/** The model answered but not with an offered label: asking again on another process would not help. */
class ChoiceError extends Error {}

async function answer(stream: Query, labels: readonly string[]): Promise<ChoiceAnswer> {
  for await (const message of stream) {
    if (message.type !== "result") continue;
    if (message.subtype !== "success" || message.is_error) throw new Error(`claude router failed (${message.subtype}): ${"result" in message ? message.result : JSON.stringify(message)}`);
    const result = message.structured_output ?? message.result;
    const reason = typeof result === "object" && result !== null && "reason" in result && typeof result.reason === "string" ? result.reason : undefined;
    let choice: string;
    try {
      choice = parseClaudeChoice(result, labels);
    } catch (error) {
      throw new ChoiceError(error instanceof Error ? error.message : String(error));
    }
    return { choice, ...(reason === undefined ? {} : { reason }) };
  }
  throw new Error("claude router ended without a result message");
}
