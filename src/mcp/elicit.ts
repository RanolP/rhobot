/** What a server asked the user to confirm (MCP form elicitation): its message and the form it wants back. */
export type Elicitation = { server: string; message: string; schema: Record<string, unknown> };
export type ElicitResult = { action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> };

export const CONFIRM_CHOICES = ["허용", "거절"] as const;
/** Offered when the server's form has a persistent allow (Google: ALLOW_OWNER_ALWAYS etc.), so the same owner or file stops asking. */
export const ALWAYS_CHOICE = "항상 허용";

/**
 * MCP servers (Google Workspace) ask the user to confirm some actions mid-call through form elicitation. The hub has no
 * user at hand while a tool runs, so the gate turns it into the same grant flow as a repo grant: the first call is
 * declined and remembered; the agent asks the user (mcp_confirm opens a decision); the user's 허용, recorded from the
 * answer itself and never from the model, lets the next identical request through once. 항상 허용 answers with the
 * narrowest persistent choice the server offered, so the server itself stops asking for that owner or resource.
 */
export class ElicitGate {
  readonly #pending = new Map<string, Elicitation>();
  readonly #approved = new Map<string, "once" | "always">();
  readonly #asked = new Map<string, string>();

  /** The answer to one elicitation: accepted once when the user approved that exact request, else declined and kept pending. */
  handle(request: Elicitation): ElicitResult {
    const key = keyOf(request);
    const mode = this.#approved.get(key);
    if (mode !== undefined) {
      this.#approved.delete(key);
      this.#pending.delete(key);
      return { action: "accept", content: fill(request.schema, mode === "always") };
    }
    this.#pending.set(key, request);
    return { action: "decline" };
  }

  /** The latest request a server is waiting on, if any. */
  pendingFor(server: string): Elicitation | undefined {
    return [...this.#pending.values()].filter((e) => e.server === server).at(-1);
  }

  /** The choices to offer for a request: 항상 허용 only when the server's form has a persistent allow. */
  choicesFor(request: Elicitation): string[] {
    return persistentChoice(request.schema) === undefined ? [...CONFIRM_CHOICES] : [CONFIRM_CHOICES[0], ALWAYS_CHOICE, CONFIRM_CHOICES[1]];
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
    if (choice === CONFIRM_CHOICES[0]) this.#approved.set(key, "once");
    else if (choice === ALWAYS_CHOICE) this.#approved.set(key, "always");
    else this.#pending.delete(key);
    return true;
  }
}

const keyOf = (request: Elicitation): string => `${request.server}\n${request.message}`;

/** Each field of the form, from standard JSON Schema properties or Google's top-level fields with enumSchema.enumList. */
function fieldsOf(schema: Record<string, unknown>): [string, Record<string, unknown>][] {
  const properties = (schema["properties"] ?? Object.fromEntries(Object.entries(schema).filter(([, v]) => typeof v === "object" && v !== null && !Array.isArray(v)))) as Record<string, Record<string, unknown>>;
  return Object.entries(properties).map(([name, raw]) => {
    const enumSchema = raw["enumSchema"] as { enumList?: unknown[] } | undefined;
    return [name, enumSchema?.enumList ? { ...raw, enum: enumSchema.enumList } : raw];
  });
}

/** The narrowest persistent allow the form offers (owner, resource, audience, then tool), if any. */
function persistentChoice(schema: Record<string, unknown>): string | undefined {
  for (const [, field] of fieldsOf(schema)) {
    if (!Array.isArray(field["enum"])) continue;
    const values = field["enum"].map(String);
    for (const scope of ["OWNER", "RESOURCE", "AUDIENCE", "TOOL"]) {
      const hit = values.find((v) => new RegExp(`^ALLOW_${scope}_ALWAYS$`, "i").test(v));
      if (hit) return hit;
    }
  }
  return undefined;
}

/** A form filled with what confirming means: each field's default, true for a boolean, the allow value of an enum. */
function fill(schema: Record<string, unknown>, always: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const persistent = always ? persistentChoice(schema) : undefined;
  for (const [name, field] of fieldsOf(schema)) {
    if (field["default"] !== undefined) out[name] = field["default"];
    else if (field["type"] === "boolean") out[name] = true;
    else if (Array.isArray(field["enum"]) && field["enum"].length > 0) {
      const values = field["enum"].map(String);
      if (persistent !== undefined && values.includes(persistent)) out[name] = persistent;
      else out[name] = values.find((v) => /allow.*once/i.test(v)) ?? values.find((v) => /allow|accept|approve|yes/i.test(v)) ?? values[0];
    }
  }
  return out;
}
