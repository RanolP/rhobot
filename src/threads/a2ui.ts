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
  /** window (rhobot): the name of the canvas window the surface is shown in; without it, it stands in the conversation. */
  metadata: z.looseObject({ window: z.string().trim().min(1).max(40).optional() }).optional(),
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

export type UiEntry = { afterEventId?: string; message: unknown };
/** A thread's surface as its messages leave it. window: the canvas window it is shown in. rev: how many of the thread's messages there were at the last one that touched it. */
export type Surface = { id: string; anchor?: string; window?: string; rev: number; components: Map<string, unknown>; dataModel: unknown };

const pointer = (path: string | undefined): string[] =>
  path === undefined || path === "" || path === "/" ? [] : path.replace(/^\//, "").split("/").map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));

const setAt = (root: unknown, path: string[], value: unknown): unknown => {
  if (path.length === 0) return value === null ? {} : value;
  const key = path[0] as string;
  const container: Record<string, unknown> | unknown[] = typeof root === "object" && root !== null ? (Array.isArray(root) ? [...root] : { ...root }) : {};
  const rest = path.slice(1);
  if (Array.isArray(container)) {
    const index = key === "-" ? container.length : Number(key);
    if (!Number.isInteger(index) || index < 0) return container;
    if (rest.length === 0 && value === null) container.splice(index, 1);
    else container[index] = setAt(container[index], rest, value);
    return container;
  }
  if (rest.length === 0 && value === null) delete container[key];
  else container[key] = setAt(container[key], rest, value);
  return container;
};

/** Folds a thread's A2UI messages per surface: createSurface opens, updateComponents replaces by id, updateDataModel sets at a JSON Pointer (null removes), deleteSurface drops. */
export function foldSurfaces(ui: readonly UiEntry[]): Surface[] {
  const surfaces = new Map<string, Surface>();
  ui.forEach(({ afterEventId, message }, i) => {
    if (typeof message !== "object" || message === null) return;
    const record = message as Record<string, unknown>;
    const body = (key: string) => (typeof record[key] === "object" && record[key] !== null ? (record[key] as Record<string, unknown>) : undefined);
    const create = body("createSurface");
    const update = body("updateComponents");
    const data = body("updateDataModel");
    const del = body("deleteSurface");
    const components = (list: unknown, into: Map<string, unknown>) => {
      if (!Array.isArray(list)) return;
      for (const c of list) if (typeof c === "object" && c !== null && typeof (c as { id?: unknown }).id === "string") into.set((c as { id: string }).id, c);
    };
    const touched = (id: unknown): Surface | undefined => {
      const surface = typeof id === "string" ? surfaces.get(id) : undefined;
      if (surface) surface.rev = i + 1;
      return surface;
    };
    if (create && typeof create["surfaceId"] === "string") {
      const name = (create["metadata"] as { window?: unknown } | null | undefined)?.window;
      const surface: Surface = { id: create["surfaceId"], rev: i + 1, components: new Map(), dataModel: create["dataModel"] ?? {} };
      if (afterEventId !== undefined) surface.anchor = afterEventId;
      if (typeof name === "string" && name.trim() !== "") surface.window = name.trim();
      components(create["components"], surface.components);
      surfaces.delete(surface.id);
      surfaces.set(surface.id, surface);
    } else if (update) {
      const surface = touched(update["surfaceId"]);
      if (surface) components(update["components"], surface.components);
    } else if (data) {
      const surface = touched(data["surfaceId"]);
      if (surface) surface.dataModel = setAt(surface.dataModel, pointer(typeof data["path"] === "string" ? data["path"] : undefined), data["value"]);
    } else if (del && typeof del["surfaceId"] === "string") {
      surfaces.delete(del["surfaceId"]);
    }
  });
  return [...surfaces.values()];
}

/** The most of one surface's data model told back to the agent. */
const MODEL_MAX = 6000;
/** About how many pixels of a window the user sees without scrolling. Only the browser knows the real number, so this is a hint. */
const FOLD = 800;
/**
 * What show_ui does with its messages: checks them all, keeps those that change something and tells what the surfaces they
 * name hold now, the user's own input included (updateComponents with no components only reads). Throws on one that names no surface.
 */
export function showSurfaces(messages: readonly unknown[], before: readonly UiEntry[], record: (message: A2uiMessage) => void): string {
  const valid = messages.map(validateA2ui);
  const open = new Set(foldSurfaces(before).map((s) => s.id));
  const named = new Set<string>();
  const changes: A2uiMessage[] = [];
  for (const message of valid) {
    const key = Object.keys(message).find((k) => k !== "version") as string;
    const { surfaceId: id, components } = message[key] as { surfaceId: string; components?: unknown[] };
    if (key === "createSurface") open.add(id);
    else if (!open.has(id)) throw new Error(`${key}: no surface ${id} in this thread; ${open.size === 0 ? "none is open" : `open: ${[...open].join(", ")}`}. createSurface comes first`);
    if (key === "deleteSurface") open.delete(id);
    named.add(id);
    if (key !== "updateComponents" || components?.length !== 0) changes.push(message);
  }
  changes.forEach(record);
  const now = foldSurfaces([...before, ...changes.map((message) => ({ message }))]).filter((s) => named.has(s.id));
  const told = now.map((s) => {
    const model = JSON.stringify(s.dataModel);
    return `${s.id}${s.window === undefined ? "" : ` (window "${s.window}", ui:${s.id})`} dataModel: ${model.length > MODEL_MAX ? `${model.slice(0, MODEL_MAX)}… (cut)` : model}`;
  });
  const tall = changes.flatMap((message) => {
    const { components = [] } = (message["createSurface"] ?? message["updateComponents"] ?? {}) as { components?: Record<string, unknown>[] };
    return components.filter((c) => c["component"] === "Html" && Number(c["height"]) > FOLD).map((c) => `Html "${String(c["id"])}" is ${Number(c["height"])}px high and a window often shows about ${FOLD}px, so what you added may be below the fold. Look at it in the panel before saying it is there.`);
  });
  return [changes.length === 0 ? "Nothing changed." : `${changes.length} message(s) shown in the panel only; Telegram users don't see it, so also send_message a short pointer if the user may be on Telegram.`, ...tall, ...told].join("\n");
}
