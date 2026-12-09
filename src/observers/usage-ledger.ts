import { JsonlFile } from "../durable/journal.ts";

/** What one model run cost: the SDK result's total_cost_usd, duration, turns and modelUsage folded per model. */
export type RunStats = { costUsd: number; durationMs: number; numTurns: number; models: Record<string, { input: number; output: number; cacheRead: number; cacheCreation: number; costUsd: number }>; cache?: FirstCall };

/** The prompt cache at the first model call of an agent run: tokens read from / written to the cache, and a hash of the system prompt it was sent with. */
export type FirstCall = { read: number; creation: number; promptHash: string; toolsHash?: string };

/** Usage of one model call (the API's snake_case usage) as a FirstCall; toolsHash is a hash of the session's init tool list and MCP server status. */
export function firstCallOf(usage: unknown, promptHash: string, toolsHash?: string): FirstCall | undefined {
  if (typeof usage !== "object" || usage === null) return undefined;
  const u = usage as Record<string, unknown>;
  return { read: num(u["cache_read_input_tokens"]), creation: num(u["cache_creation_input_tokens"]), promptHash, ...(toolsHash === undefined ? {} : { toolsHash }) };
}

const CACHE_TTL_MS = 5 * 60_000;

/**
 * First-call cache misses of agent runs and their likely cause, per thread in time order. A miss is a first call that wrote more to the cache than it read
 * (the session prefix was not cached). Cause: new-session (first run seen in the thread), new-session-warm (first run, though another thread had run the
 * same agent and system prompt within the TTL: something outside the system prompt, such as per-thread tool descriptions, keeps the prefix from being shared), prompt-changed (system prompt hash differs from the thread's previous run:
 * a memory block, skill or config edit), ttl (more than 5 minutes since the previous run ended), unknown otherwise.
 */
export function cacheMisses(rows: UsageRow[], sinceMs = 0) {
  const last = new Map<string, { endMs: number; promptHash: string }>();
  const lastShared = new Map<string, { endMs: number; toolsHash?: string }>();
  const causes: Record<string, { misses: number; creation: number }> = {};
  let runs = 0;
  let misses = 0;
  const examples: { at: string; threadId: string; agent?: string; eventType?: string; cause: string; read: number; creation: number; gapMin?: number }[] = [];
  for (const r of [...rows].filter((r) => r.kind === "agent" && r.cache !== undefined && r.threadId !== undefined).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
    const c = r.cache!;
    const threadId = r.threadId!;
    const endMs = Date.parse(r.at);
    const startMs = endMs - r.durationMs;
    const prev = last.get(threadId);
    last.set(threadId, { endMs, promptHash: c.promptHash });
    // Another thread's run with the same agent and system prompt shortly before: a new session should then have found the shared prefix warm.
    const shareKey = `${r.agent ?? ""}:${c.promptHash}`;
    const sharedEnd = lastShared.get(shareKey);
    lastShared.set(shareKey, { endMs, ...(c.toolsHash === undefined ? {} : { toolsHash: c.toolsHash }) });
    if (endMs < sinceMs) continue; // earlier rows only set the thread's previous run
    runs++;
    if (c.creation <= c.read) continue;
    misses++;
    const gap = prev === undefined ? undefined : startMs - prev.endMs;
    const warm = sharedEnd !== undefined && startMs - sharedEnd.endMs <= CACHE_TTL_MS;
    // A warm miss whose tool list differed from the warm run's is blamed on the tools (-tools); with the same tools, on something else (-same-tools).
    const shared = warm ? sharedEnd?.toolsHash : undefined;
    const warmCause = shared === undefined || c.toolsHash === undefined ? "new-session-warm" : c.toolsHash === shared ? "new-session-warm-same-tools" : "new-session-warm-tools";
    const cause = prev === undefined ? (warm ? warmCause : "new-session") : prev.promptHash !== c.promptHash ? "prompt-changed" : gap !== undefined && gap > CACHE_TTL_MS ? "ttl" : "unknown";
    const b = (causes[cause] ??= { misses: 0, creation: 0 });
    b.misses++;
    b.creation += c.creation;
    examples.push({ at: r.at, threadId, ...(r.agent === undefined ? {} : { agent: r.agent }), ...(r.eventType === undefined ? {} : { eventType: r.eventType }), cause, read: c.read, creation: c.creation, ...(gap === undefined ? {} : { gapMin: Math.round(gap / 6000) / 10 }) });
  }
  return { runs, firstCallMisses: misses, missRate: runs === 0 ? 0 : Math.round((misses / runs) * 100) / 100, byCause: causes, recentMisses: examples.slice(-10) };
}

/** One ledger row: kind is what ran (agent: a thread turn; annotator; classifier), eventType the event an agent turn handled. */
export type UsageRow = { at: string; kind: "agent" | "annotator" | "classifier" | "front"; threadId?: string; eventType?: string; agent?: string } & RunStats;

function num(x: unknown): number {
  return typeof x === "number" && Number.isFinite(x) ? x : 0;
}

/** RunStats from an SDK result message (success or error); undefined when it carries no cost. */
export function statsOf(result: unknown): RunStats | undefined {
  if (typeof result !== "object" || result === null) return undefined;
  const r = result as Record<string, unknown>;
  if (typeof r["total_cost_usd"] !== "number") return undefined;
  const models: RunStats["models"] = {};
  const mu = r["modelUsage"];
  if (typeof mu === "object" && mu !== null) {
    for (const [model, u] of Object.entries(mu as Record<string, Record<string, unknown>>)) {
      models[model] = { input: num(u["inputTokens"]), output: num(u["outputTokens"]), cacheRead: num(u["cacheReadInputTokens"]), cacheCreation: num(u["cacheCreationInputTokens"]), costUsd: num(u["costUSD"]) };
    }
  }
  return { costUsd: num(r["total_cost_usd"]), durationMs: num(r["duration_ms"]), numTurns: num(r["num_turns"]), models };
}

type Bucket = { runs: number; costUsd: number; input: number; output: number; cacheRead: number; cacheCreation: number; durationMs: number };
const empty = (): Bucket => ({ runs: 0, costUsd: 0, input: 0, output: 0, cacheRead: 0, cacheCreation: 0, durationMs: 0 });
const round = (b: Bucket) => ({ ...b, costUsd: Math.round(b.costUsd * 100) / 100, durationMs: Math.round(b.durationMs) });
const KST_MS = 9 * 3_600_000;

/** Aggregates rows since a time: totals, per day (Asia/Seoul), per kind, per model, per event type, per thread (top 10) and the 10 costliest runs. */
export function summarize(rows: UsageRow[], sinceMs: number) {
  const recent = rows.filter((r) => Date.parse(r.at) >= sinceMs);
  const total = empty();
  const by = { day: new Map<string, Bucket>(), kind: new Map<string, Bucket>(), model: new Map<string, Bucket>(), eventType: new Map<string, Bucket>(), thread: new Map<string, Bucket>() };
  const add = (map: Map<string, Bucket>, key: string, r: { costUsd: number; durationMs: number; input: number; output: number; cacheRead: number; cacheCreation: number }, runs = 1) => {
    const b = map.get(key) ?? empty();
    b.runs += runs;
    b.costUsd += r.costUsd;
    b.durationMs += r.durationMs;
    b.input += r.input;
    b.output += r.output;
    b.cacheRead += r.cacheRead;
    b.cacheCreation += r.cacheCreation;
    map.set(key, b);
  };
  for (const r of recent) {
    const t = Object.values(r.models).reduce((a, m) => ({ input: a.input + m.input, output: a.output + m.output, cacheRead: a.cacheRead + m.cacheRead, cacheCreation: a.cacheCreation + m.cacheCreation }), { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 });
    const row = { ...t, costUsd: r.costUsd, durationMs: r.durationMs };
    total.runs++;
    total.costUsd += r.costUsd;
    total.durationMs += r.durationMs;
    total.input += t.input;
    total.output += t.output;
    total.cacheRead += t.cacheRead;
    total.cacheCreation += t.cacheCreation;
    add(by.day, new Date(Date.parse(r.at) + KST_MS).toISOString().slice(0, 10), row);
    add(by.kind, r.kind, row);
    if (r.eventType !== undefined) add(by.eventType, r.eventType, row);
    if (r.threadId !== undefined) add(by.thread, r.threadId, row);
    for (const [model, m] of Object.entries(r.models)) add(by.model, model, { ...m, durationMs: 0 }, 1);
  }
  const table = (map: Map<string, Bucket>, top?: number) => {
    const list = [...map.entries()].sort((a, b) => b[1].costUsd - a[1].costUsd);
    return Object.fromEntries((top === undefined ? list : list.slice(0, top)).map(([k, b]) => [k, round(b)]));
  };
  const cacheHit = total.input + total.cacheRead + total.cacheCreation === 0 ? 0 : total.cacheRead / (total.input + total.cacheRead + total.cacheCreation);
  return {
    since: new Date(sinceMs).toISOString(),
    total: { ...round(total), cacheHitRate: Math.round(cacheHit * 100) / 100 },
    cache: cacheMisses(rows, sinceMs),
    byDay: Object.fromEntries([...by.day.entries()].sort().map(([k, b]) => [k, round(b)])),
    byKind: table(by.kind),
    byModel: table(by.model),
    byEventType: table(by.eventType),
    topThreads: table(by.thread, 10),
    costliestRuns: [...recent].sort((a, b) => b.costUsd - a.costUsd).slice(0, 10).map((r) => ({ at: r.at, kind: r.kind, threadId: r.threadId, eventType: r.eventType, agent: r.agent, costUsd: Math.round(r.costUsd * 100) / 100, numTurns: r.numTurns, durationMs: r.durationMs })),
  };
}

/** Append-only usage.jsonl in the data dir: one row per model run (thread turns, the annotator, the classifier, the front). */
export class UsageLedger {
  readonly #file: JsonlFile;

  constructor(file: string) {
    this.#file = new JsonlFile(file);
  }

  /** The full model id each run reported, newest last; read from the file once, then kept up to date by record. */
  #seen: string[] | undefined;

  record(row: Omit<UsageRow, "at"> & { at?: string }): void {
    this.#file.append({ ...row, at: row.at ?? new Date().toISOString() });
    if (this.#seen !== undefined) this.#seen.push(...Object.keys(row.models ?? {}));
  }

  /** The full id an alias ran as lately ("opus" → "claude-opus-5-5"); a name that is not a bare alias comes back as it is. */
  modelId(name: string): string {
    if (!/^[a-z]+$/.test(name)) return name;
    if (this.#seen === undefined) {
      this.#seen = [];
      for (const r of this.#file.read(() => {}) as UsageRow[]) if (typeof r.models === "object" && r.models !== null) this.#seen.push(...Object.keys(r.models));
      if (this.#seen.length > 5000) this.#seen = this.#seen.slice(-5000);
    }
    for (let i = this.#seen.length - 1; i >= 0; i--) if ((this.#seen[i] as string).split("-").includes(name)) return this.#seen[i] as string;
    return name;
  }

  summary(days: number, now = Date.now()): ReturnType<typeof summarize> {
    const rows = (this.#file.read(() => {}) as UsageRow[]).filter((r) => typeof r.at === "string" && typeof r.costUsd === "number" && typeof r.models === "object" && r.models !== null);
    return summarize(rows, now - days * 86_400_000);
  }
}
