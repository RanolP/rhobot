import { query } from "@anthropic-ai/claude-agent-sdk";
import { sdkEnv } from "../threads/agent-thread.ts";
import type { ChoiceAnswer, ChoiceRequest, Router } from "./router.ts";

export type ClaudeRouterOptions = {
  model: string;
  /** The natural-language routing prompt, used as the system prompt. */
  instructions: string;
  oauthToken: string;
};

/** Accepts the structured answer {choice} (or a bare label) and returns it only when it is one of the offered labels. */
export function parseClaudeChoice(answer: unknown, labels: readonly string[]): string {
  const choice = typeof answer === "string" ? answer.trim() : typeof answer === "object" && answer !== null && "choice" in answer && typeof answer.choice === "string" ? answer.choice.trim() : undefined;
  if (choice === undefined || !labels.includes(choice)) {
    throw new Error(`claude router answered ${JSON.stringify(answer)}, not one of: ${labels.join(", ")}`);
  }
  return choice;
}

/** Router over the Claude subscription: one Agent SDK query with a json_schema answer restricted to the offered labels. */
export class ClaudeRouter implements Router {
  readonly #options: ClaudeRouterOptions;

  constructor(options: ClaudeRouterOptions) {
    this.#options = options;
  }

  async choose({ state, criteria }: ChoiceRequest): Promise<ChoiceAnswer> {
    const labels = Object.keys(criteria);
    const stream = query({
      prompt: `state:\n${JSON.stringify(state, null, 2)}\n\ncriteria:\n${JSON.stringify(criteria, null, 2)}`,
      options: {
        model: this.#options.model,
        systemPrompt: { type: "custom", prompt: this.#options.instructions },
        // The structured answer is delivered through an extra turn, so one turn is not enough.
        maxTurns: 3,
        tools: [],
        settingSources: [],
        // reason comes first so the one-line justification is written before the label; it is kept for the route log.
        outputFormat: { type: "json_schema", schema: { type: "object", properties: { reason: { type: "string", description: "한 문장: 왜 이 선택지인지" }, choice: { type: "string", enum: labels } }, required: ["reason", "choice"], additionalProperties: false } },
        env: sdkEnv(this.#options.oauthToken),
      },
    });
    for await (const message of stream) {
      if (message.type !== "result") continue;
      if (message.subtype !== "success" || message.is_error) throw new Error(`claude router failed (${message.subtype}): ${"result" in message ? message.result : JSON.stringify(message)}`);
      const answer = message.structured_output ?? message.result;
      const reason = typeof answer === "object" && answer !== null && "reason" in answer && typeof answer.reason === "string" ? answer.reason : undefined;
      return { choice: parseClaudeChoice(answer, labels), ...(reason === undefined ? {} : { reason }) };
    }
    throw new Error("claude router ended without a result message");
  }
}
