import { keepNothing, type Keep, type KeptMap } from "../durable/kept.ts";

/** What a server asked the user to confirm (MCP form elicitation): its message and the form it wants back. */
export type Elicitation = { server: string; message: string; schema: Record<string, unknown> };
export type ElicitResult = { action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> };
/** The call a confirmation is about, for the auto-mode classifier. */
export type ElicitCall = Elicitation & { tool: string; args: Record<string, unknown> };
export type AutoVerdict = { allow: boolean; reason: string };
/** Auto mode: judges one confirmation in the user's place; allow false sends it to the user. */
export type ElicitClassifier = (call: ElicitCall) => Promise<AutoVerdict>;

export const CONFIRM_CHOICES = ["허용", "거절"] as const;

/**
 * MCP servers (Google Workspace) ask the user to confirm some actions mid-call through form elicitation. Auto mode first:
 * a classifier (src/mcp/auto-mode.ts) judges the action and lets routine ones through (reads, copies into the user's own
 * Drive), so the user is not asked for each file. What it does not allow goes the grant way: the call is declined and
 * remembered, the agent asks the user (mcp_confirm opens a decision), and the user's 허용, recorded from the answer itself
 * and never from the model, lets the next identical request through once.
 */
export class ElicitGate {
  readonly #pending: KeptMap<Elicitation>;
  readonly #approved: KeptMap<true>;
  readonly #asked: KeptMap<string>;
  readonly #classifier: ElicitClassifier | undefined;
  readonly #log: (message: string) => void;

  /** keep: the user's answer may come after a restart, and so may the call it lets through. */
  constructor(options: { classifier?: ElicitClassifier; log?: (message: string) => void; keep?: Keep } = {}) {
    const keep = options.keep ?? keepNothing;
    this.#pending = keep("elicit-pending", 50);
    this.#approved = keep("elicit-approved", 50);
    this.#asked = keep("elicit-asked", 50);
    this.#classifier = options.classifier;
    this.#log = options.log ?? (() => undefined);
  }

  /** The answer to one elicitation: accepted once when the user approved that exact request, else declined and kept pending. */
  handle(request: Elicitation): ElicitResult {
    const key = keyOf(request);
    if (this.#approved.delete(key)) {
      this.#pending.delete(key);
      return { action: "accept", content: fill(request.schema) };
    }
    this.#pending.set(key, request);
    return { action: "decline" };
  }

  /** handle with auto mode: a user approval first, then the classifier, then the user. A classifier failure asks the user. */
  async decide(call: ElicitCall): Promise<ElicitResult> {
    const key = keyOf(call);
    if (!this.#approved.has(key) && this.#classifier !== undefined) {
      const verdict = await this.#classifier(call).catch((error: unknown): AutoVerdict => ({ allow: false, reason: `classifier failed: ${error instanceof Error ? error.message : String(error)}` }));
      this.#log(`auto mode ${call.server} ${call.tool}: ${verdict.allow ? "allowed" : "asks the user"} (${verdict.reason})`);
      if (verdict.allow) return { action: "accept", content: fill(call.schema) };
    }
    return this.handle(call);
  }

  /** The latest request a server is waiting on, if any. */
  pendingFor(server: string): Elicitation | undefined {
    return [...this.#pending.values()].filter((e) => e.server === server).at(-1);
  }

  /** Binds a decision (its request id) to the pending request it asks about. */
  stage(requestId: string, request: Elicitation): void {
    this.#asked.set(requestId, keyOf(request));
  }

  /** The user's answer (the choice text) to a staged decision. False when the id is not one of the gate's. */
  resolve(requestId: string, choice: string): boolean {
    const key = this.#asked.get(requestId);
    if (key === undefined) return false;
    this.#asked.delete(requestId);
    if (choice === CONFIRM_CHOICES[0]) this.#approved.set(key, true);
    else this.#pending.delete(key);
    return true;
  }
}

const keyOf = (request: Elicitation): string => `${request.server}\n${request.message}`;

/** A form filled with what confirming means: each field's default, true for a boolean, the allow-once value of an enum. */
function fill(schema: Record<string, unknown>): Record<string, unknown> {
  // Standard JSON Schema keeps fields under properties; Google's form puts them at the top level with enumSchema.enumList.
  const properties = (schema["properties"] ?? Object.fromEntries(Object.entries(schema).filter(([, v]) => typeof v === "object" && v !== null && !Array.isArray(v)))) as Record<string, Record<string, unknown>>;
  const out: Record<string, unknown> = {};
  for (const [name, raw] of Object.entries(properties)) {
    const enumSchema = raw["enumSchema"] as { enumList?: unknown[] } | undefined;
    const field = enumSchema?.enumList ? { ...raw, enum: enumSchema.enumList } : raw;
    if (field["default"] !== undefined) out[name] = field["default"];
    else if (field["type"] === "boolean") out[name] = true;
    else if (Array.isArray(field["enum"]) && field["enum"].length > 0) {
      // Google's approval_choice lists ALLOW_ONCE / ALLOW_*_ALWAYS / DENY_ONCE: allow this one request, so once.
      const values = field["enum"].map(String);
      out[name] = values.find((v) => /allow.*once/i.test(v)) ?? values.find((v) => /allow|accept|approve|yes/i.test(v)) ?? values[0];
    }
  }
  return out;
}
