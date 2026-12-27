import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * A digest of the raw Messages API request dumps (claude-backend.ts threadEnv, OTEL_LOG_RAW_API_BODIES) for
 * self_review_data's capture section: per request the hash of each tool definition and system block, and where
 * cache_control sits, so the cache prefix of two sessions can be diffed without reading whole prompts.
 */
const hash = (value: unknown) => createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex").slice(0, 10);

/** The request body inside a dump, whichever wrapper the exporter puts around it. */
function findRequest(value: unknown, depth = 0): Record<string, unknown> | undefined {
  if (depth > 4 || value === null || typeof value !== "object") return undefined;
  const v = value as Record<string, unknown>;
  if (Array.isArray(v.messages) && ("system" in v || "tools" in v || "model" in v)) return v;
  for (const child of Object.values(v)) {
    const parsed = typeof child === "string" && child.startsWith("{") ? safeParse(child) : child;
    const found = findRequest(parsed, depth + 1);
    if (found) return found;
  }
  return undefined;
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function summarizeCapture(dir: string, limit = 20): unknown {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return { files: 0 };
  }
  const files = names
    .filter((n) => n.endsWith(".json") && !n.includes("response"))
    .map((n) => ({ n, at: statSync(join(dir, n)).mtimeMs }))
    .sort((a, b) => a.at - b.at)
    .slice(-limit);
  // A tool list is ~200 entries and the same across most requests: list each distinct one once (toolSets) with
  // its byte size per tool, and let requests point at it by hash, so the section fits in one tool result.
  const toolSets: Record<string, { bytes: number; count: number; largest: string[]; tools: string[] }> = {};
  const requests = files.map(({ n, at }) => {
    const req = findRequest(safeParse(readFileSync(join(dir, n), "utf8")));
    if (!req) return { file: n, at: new Date(at).toISOString(), unparsed: true };
    const system = Array.isArray(req.system) ? req.system : req.system === undefined ? [] : [{ text: req.system }];
    const tools = Array.isArray(req.tools) ? req.tools : [];
    const messages = req.messages as unknown[];
    const toolsHash = hash(tools);
    const sized = tools.map((t: { name?: string; cache_control?: unknown }) => ({ t, bytes: JSON.stringify(t).length }));
    const toolsBytes = sized.reduce((s, x) => s + x.bytes, 0);
    if (!toolSets[toolsHash]) {
      const entries = sized.map((x) => `${x.t.name}:${hash(x.t)}${x.t.cache_control ? "*" : ""}`);
      // Only the first set is listed whole; later ones show what differs from it.
      const base = Object.values(toolSets)[0]?.tools;
      toolSets[toolsHash] = {
        bytes: toolsBytes,
        count: tools.length,
        largest: [...sized].sort((a, b) => b.bytes - a.bytes).slice(0, 10).map((x) => `${x.t.name}:${x.bytes}`),
        tools: base ? [...entries.filter((e) => !base.includes(e)).map((e) => `+${e}`), ...base.filter((e) => !entries.includes(e)).map((e) => `-${e}`)] : entries,
      };
    }
    const systemBytes = system.reduce((s: number, b: { text?: string }) => s + (b.text?.length ?? 0), 0);
    return {
      file: n,
      at: new Date(at).toISOString(),
      model: req.model,
      user: (req.metadata as { user_id?: string } | undefined)?.user_id,
      system: system.map((b: { text?: string; cache_control?: unknown }) => ({ len: b.text?.length, hash: hash(b.text ?? b), cache: b.cache_control ?? undefined, head: b.text?.slice(0, 60) })),
      systemBytes,
      toolsHash,
      toolsBytes,
      messagesBytes: JSON.stringify(messages).length,
      messages: messages.length,
      firstMessage: messages.length > 0 ? hash(messages[0]) : undefined,
      otherKeys: Object.keys(req).filter((k) => !["system", "tools", "messages", "model", "metadata"].includes(k)).map((k) => `${k}:${hash(req[k])}`),
    };
  });
  return { files: names.length, sample: names.slice(0, 5), toolSets, requests };
}
