import { z } from "zod";

/**
 * A2UI v1.0 server-to-client messages (https://a2ui.org/specification/v1_0/): an envelope {"version":"1.0", <one key>}.
 * callRendererFunction and agentFunctionResponse are part of the envelope but need a client round trip this host does
 * not offer, so they are rejected by name.
 */
const COMPONENT_ID = /^[\p{ID_Start}_]\p{ID_Continue}*$/u;
const Component = z.looseObject({
  id: z.string().regex(COMPONENT_ID, "component id must be an identifier (letters, digits, underscore; no hyphens)"),
  component: z.string().min(1),
});
const SurfaceId = z.string().min(1);
const CreateSurface = z.looseObject({
  surfaceId: SurfaceId,
  catalogId: z.string().optional(),
  sendDataModel: z.boolean().optional(),
  components: z.array(Component).optional(),
  dataModel: z.unknown().optional(),
  metadata: z.unknown().optional(),
});
const UpdateComponents = z.looseObject({ surfaceId: SurfaceId, components: z.array(Component) });
const UpdateDataModel = z.looseObject({ surfaceId: SurfaceId, path: z.string().optional(), value: z.unknown() });
const DeleteSurface = z.looseObject({ surfaceId: SurfaceId });

const KEYS = {
  createSurface: CreateSurface,
  updateComponents: UpdateComponents,
  updateDataModel: UpdateDataModel,
  deleteSurface: DeleteSurface,
} as const;
const UNSUPPORTED = ["callRendererFunction", "agentFunctionResponse"];

export type A2uiMessage = { version: "1.0" } & Record<string, unknown>;

/** Throws an Error describing what to fix; returns the message unchanged when it is a valid, supported A2UI v1.0 message. */
export function validateA2ui(message: unknown): A2uiMessage {
  if (typeof message !== "object" || message === null || Array.isArray(message)) throw new Error("each message must be an object");
  const record = message as Record<string, unknown>;
  if (record["version"] !== "1.0") throw new Error('message.version must be "1.0"');
  const keys = Object.keys(record).filter((k) => k !== "version");
  const allowed = Object.keys(KEYS).join(", ");
  if (keys.length !== 1) throw new Error(`message needs exactly one of ${allowed} next to version; got ${keys.length === 0 ? "none" : keys.join(", ")}`);
  const key = keys[0] as string;
  if (UNSUPPORTED.includes(key)) throw new Error(`${key} is not supported by show_ui (this host has no renderer function round trip); use ${allowed}`);
  const schema = (KEYS as Record<string, z.ZodType>)[key];
  if (!schema) throw new Error(`unknown message key ${key}; use ${allowed}`);
  const body = record[key];
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new Error(`${key}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(value)"} ${i.message}`).join("; ")}`);
  if (key === "updateDataModel" && !(typeof body === "object" && body !== null && "value" in body)) {
    throw new Error("updateDataModel: value is required (null removes the key)");
  }
  return record as A2uiMessage;
}
