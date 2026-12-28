import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * A digest of the raw Messages API request dumps (claude-backend.ts threadEnv, OTEL_LOG_RAW_API_BODIES) for
 * self_review_data's capture section: the first request of each session and every request that missed the cache, with the
 * hash of each tool definition and system block, where cache_control sits, and what the response read from and wrote to the
 * cache, so the prefixes of two sessions can be diffed without reading whole prompts.
 */
const hash = (value: unknown) => createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex").slice(0, 10);

type Json = Record<string, unknown>;

/** The first object inside a dump that matches, whichever wrapper the exporter puts around it. */
function find(value: unknown, match: (v: Json) => boolean, depth = 0): Json | undefined {
  if (depth > 4 || value === null || typeof value !== "object") return undefined;
  const v = value as Json;
  if (match(v)) return v;
  for (const child of Object.values(v)) {
    const found = find(typeof child === "string" && child.startsWith("{") ? safeParse(child) : child, match, depth + 1);
    if (found) return found;
  }
  return undefined;
}
const isRequest = (v: Json) => Array.isArray(v.messages) && ("system" in v || "tools" in v || "model" in v);
const isResponse = (v: Json) => typeof v.id === "string" && v.id.startsWith("msg_") && typeof v.usage === "object" && v.usage !== null;

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The session a request belongs to: Claude Code writes metadata.user_id as JSON with a session_id. */
function sessionOf(req: Json): string {
  const user = (req.metadata as { user_id?: string } | undefined)?.user_id ?? "";
  return (safeParse(user) as { session_id?: string } | undefined)?.session_id ?? user;
}

export function summarizeCapture(dir: string, limit = 60): unknown {
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return { files: 0 };
  }
  const responses = new Map<string, { read: number; creation: number; missReason?: unknown }>();
  const requests: { at: number; session: string; previous?: string; messages: number; toolsHash: string; tools: string[]; row: Json }[] = [];
  let unparsed = 0;
  for (const n of names) {
    const path = join(dir, n);
    const dump = safeParse(readFileSync(path, "utf8"));
    if (n.includes("response")) {
      const res = find(dump, isResponse);
      if (!res) unparsed++;
      else {
        const usage = res.usage as Record<string, number | undefined>;
        const missReason = (res.diagnostics as { cache_miss_reason?: unknown } | null | undefined)?.cache_miss_reason;
        responses.set(res.id as string, { read: usage["cache_read_input_tokens"] ?? 0, creation: usage["cache_creation_input_tokens"] ?? 0, ...(missReason ? { missReason } : {}) });
      }
      continue;
    }
    const req = find(dump, isRequest);
    if (!req) {
      unparsed++;
      continue;
    }
    const tools = (Array.isArray(req.tools) ? req.tools : []) as { name?: string; cache_control?: unknown }[];
    if (tools.length === 0) continue; // side calls such as naming a session: they share no prefix with thread turns
    const system = (Array.isArray(req.system) ? req.system : [{ text: req.system }]) as { text?: string; cache_control?: unknown }[];
    const messages = req.messages as unknown[];
    const at = statSync(path).mtimeMs;
    const session = sessionOf(req);
    const toolsHash = hash(tools);
    const previous = (req.diagnostics as { previous_message_id?: string | null } | undefined)?.previous_message_id;
    requests.push({
      at,
      session,
      ...(previous ? { previous } : {}),
      messages: messages.length,
      toolsHash,
      tools: tools.map((t) => `${t.name}:${hash(t)}${t.cache_control ? "*" : ""}`),
      row: {
        at: new Date(at).toISOString(),
        session: session.slice(0, 8),
        model: req.model,
        messages: messages.length,
        messagesBytes: JSON.stringify(messages).length,
        toolsHash,
        system: system.map((b) => `${hash(b.text ?? b)}:${b.text?.length ?? 0}${b.cache_control ? ` ${JSON.stringify(b.cache_control)}` : ""}`),
        betas: hash(req.betas ?? null),
        thinking: req.thinking,
        output_config: req.output_config,
      },
    });
  }
  requests.sort((a, b) => a.at - b.at);
  // A response dump does not name its request; the session's next request does name the response it follows.
  const seen = new Set<string>();
  const rows = requests.flatMap((r, i) => {
    const first = !seen.has(r.session) && r.messages <= 2;
    seen.add(r.session);
    const next = requests.slice(i + 1).find((x) => x.session === r.session);
    const cache = next?.previous === undefined ? undefined : responses.get(next.previous);
    const miss = cache !== undefined && cache.creation > cache.read;
    return first || miss ? [{ r, row: { ...r.row, first, ...(cache ?? { cache: "unknown" }) } }] : [];
  });
  const shown = rows.slice(-limit);
  // Each distinct tool list once: the first whole, later ones as what differs from it.
  const toolSets: Record<string, string[]> = {};
  let base: string[] | undefined;
  for (const { r } of shown) {
    if (toolSets[r.toolsHash]) continue;
    toolSets[r.toolsHash] = base ? [...r.tools.filter((e) => !base!.includes(e)).map((e) => `+${e}`), ...base.filter((e) => !r.tools.includes(e)).map((e) => `-${e}`)] : r.tools;
    base ??= r.tools;
  }
  return { files: names.length, unparsed, responses: responses.size, requests: requests.length, matched: rows.length, toolSets, rows: shown.map((x) => x.row) };
}
