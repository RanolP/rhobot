/** What a server asked the user to confirm (MCP form elicitation): its message and the form it wants back. */
export type Elicitation = { server: string; message: string; schema: Record<string, unknown> };
export type ElicitResult = { action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> };

export const CONFIRM_CHOICES = ["허용", "거절"] as const;

/**
 * MCP servers (Google Workspace) ask the user to confirm some actions mid-call through form elicitation. The hub has no
 * user at hand while a tool runs, so the gate turns it into the same grant flow as a repo grant: the first call is
 * declined and remembered; the agent asks the user (mcp_confirm opens a decision); the user's 허용, recorded from the
 * answer itself and never from the model, lets the next identical request through once.
 */
export class ElicitGate {
  readonly #pending = new Map<string, Elicitation>();
  readonly #approved = new Set<string>();
  readonly #asked = new Map<string, string>();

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

  /** The latest request a server is waiting on, if any. */
  pendingFor(server: string): Elicitation | undefined {
    return [...this.#pending.values()].filter((e) => e.server === server).at(-1);
  }

  /** Binds a decision (its request id) to the pending request it asks about. */
  stage(requestId: string, request: Elicitation): void {
    this.#asked.set(requestId, keyOf(request));
  }

  /** The user's answer to a staged decision: 허용 approves the request once. False when the id is not one of the gate's. */
  resolve(requestId: string, allowed: boolean): boolean {
    const key = this.#asked.get(requestId);
    if (key === undefined) return false;
    this.#asked.delete(requestId);
    if (allowed) this.#approved.add(key);
    else this.#pending.delete(key);
    return true;
  }
}

const keyOf = (request: Elicitation): string => `${request.server}\n${request.message}`;

/** A form filled with what confirming means: each field's default, true for a boolean, the first enum value. */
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
      // Google's approval_choice lists ALLOW_ONCE / ALLOW_ALWAYS / DENY_ONCE ...: the user allowed this one request, so once.
      const values = field["enum"].map(String);
      out[name] = values.find((v) => /allow.*once/i.test(v)) ?? values.find((v) => /allow|accept|approve|yes/i.test(v)) ?? values[0];
    }
  }
  return out;
}
