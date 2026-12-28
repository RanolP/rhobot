import { JsonlFile } from "../durable/journal.ts";

/**
 * What a model run reported: the SDK result's total_cost_usd, duration, turns and modelUsage folded per model. Cost and models are running totals of the
 * session when it was resumed or forked (sdk.d.ts, SDKResultMessage.modelUsage); perRun turns ledger rows into what each run spent. session: the session
 * the run wrote (id) and the one it resumed or forked (from; absent: a new session).
 */
export type RunStats = { session?: { id: string; from?: string }; costUsd: number; durationMs: number; numTurns: number; models: Record<string, { input: number; output: number; cacheRead: number; cacheCreation: number; costUsd: number }>; cache?: FirstCall; effort?: string; calls?: CallSample[] };

/**
 * One model call of a run, for the reasoning budget ("juice") a model spends at an effort. out: output tokens the API reported (Claude folds thinking into
 * them), think: characters of the thinking block it showed (a summary on newer models, so only a hint), vis: characters of the text and tool input it wrote.
 */
export type CallSample = { model: string; out: number; think: number; vis: number; ttftMs?: number; tps?: number };

/**
 * Collects the top-level assistant messages of a run as CallSamples; the SDK sends one message per content block under the same id, so they fold by id.
 * With partial messages on, stream events also time each call: ttftMs from the request being sent (the run start, or the latest tool results) to the first
 * content delta, tps the output tokens over the time from that first delta to message_stop (thinking included, as the model generates it).
 */
export class CallSampler {
  readonly #byId = new Map<string, CallSample>();
  #sent: number;
  #open: { id: string; sent: number; first?: number; out: number } | undefined;

  constructor(now = Date.now()) {
    this.#sent = now;
  }

  /** The next model request goes out now (tool results came back). */
  sent(now = Date.now()): void {
    this.#sent = now;
  }

  /** One raw stream event (stream_event.event) of a top-level call. */
  stream(event: unknown, now = Date.now()): void {
    if (typeof event !== "object" || event === null) return;
    const e = event as { type?: unknown; message?: { id?: unknown; model?: unknown }; usage?: Record<string, unknown> };
    if (e.type === "message_start") {
      const id = typeof e.message?.id === "string" ? e.message.id : `#${this.#byId.size}`;
      this.#open = { id, sent: this.#sent, out: 0 };
      if (!this.#byId.has(id)) this.#byId.set(id, { model: typeof e.message?.model === "string" ? e.message.model : "?", out: 0, think: 0, vis: 0 });
    } else if (e.type === "content_block_delta" && this.#open && this.#open.first === undefined) this.#open.first = now;
    else if (e.type === "message_delta" && this.#open) this.#open.out = Math.max(this.#open.out, num(e.usage?.["output_tokens"]));
    else if (e.type === "message_stop" && this.#open) {
      const o = this.#open;
      this.#open = undefined;
      const s = this.#byId.get(o.id);
      if (s === undefined || o.first === undefined) return;
      s.ttftMs = o.first - o.sent;
      const secs = (now - o.first) / 1000;
      // Under a quarter second the rate is mostly clock noise (a one-token call).
      if (o.out > 0 && secs >= 0.25) s.tps = Math.round((o.out / secs) * 10) / 10;
      if (o.out > s.out) s.out = o.out;
    }
  }

  add(message: unknown): void {
    if (typeof message !== "object" || message === null) return;
    const m = message as { id?: unknown; model?: unknown; usage?: Record<string, unknown>; content?: unknown };
    const id = typeof m.id === "string" ? m.id : `#${this.#byId.size}`;
    const s = this.#byId.get(id) ?? { model: typeof m.model === "string" ? m.model : "?", out: 0, think: 0, vis: 0 };
    s.out = Math.max(s.out, num(m.usage?.["output_tokens"]));
    for (const b of Array.isArray(m.content) ? (m.content as Record<string, unknown>[]) : []) {
      if (b["type"] === "thinking" && typeof b["thinking"] === "string") s.think += b["thinking"].length;
      else if (b["type"] === "text" && typeof b["text"] === "string") s.vis += b["text"].length;
      else if (b["type"] === "tool_use") s.vis += JSON.stringify(b["input"] ?? {}).length;
    }
    this.#byId.set(id, s);
  }

  /** At most the last 60 calls: enough for a run's medians without bloating the ledger. */
  samples(): CallSample[] {
    return [...this.#byId.values()].slice(-60);
  }
}

const median = (xs: number[]) => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
};

/**
 * The reasoning budget each model spends per call at each effort, and whether it moved. Thinking tokens are estimated as output tokens minus what the visible
 * text and tool input would cost, with the tokens-per-character of the same model's calls that showed no thinking (self-calibrating; 0.3 when none).
 * A shift is the recent window's median against the baseline's, flagged when both have enough calls and it moved by a third or more: upstream changing
 * what an effort means shows up here before it shows up in the bill.
 */
export function juice(rows: UsageRow[], now = Date.now(), recentDays = 3, baselineDays = 14) {
  const recentFrom = now - recentDays * 86_400_000;
  const baseFrom = recentFrom - baselineDays * 86_400_000;
  const calls: (CallSample & { effort: string; recent: boolean })[] = [];
  for (const r of rows) {
    const at = Date.parse(r.at);
    if (!(at >= baseFrom) || !Array.isArray(r.calls)) continue;
    // A call's sampled out is the usage on its streamed content-block messages, taken before the call finished (single digits), so a call's output is
    // the run's total output for that model spread over its calls; the sample stands only when the run reported no total for the model.
    const n = new Map<string, number>();
    for (const c of r.calls) n.set(c.model, (n.get(c.model) ?? 0) + 1);
    for (const c of r.calls) {
      const total = r.models?.[c.model]?.output;
      const out = typeof total === "number" && total > 0 ? total / (n.get(c.model) ?? 1) : c.out;
      calls.push({ ...c, out, effort: r.effort ?? "default", recent: at >= recentFrom });
    }
  }
  const perChar = new Map<string, number>();
  for (const model of new Set(calls.map((c) => c.model))) {
    const plain = calls.filter((c) => c.model === model && c.think === 0 && c.vis > 0).map((c) => c.out / c.vis);
    perChar.set(model, plain.length >= 5 ? median(plain) : 0.3);
  }
  const groups = new Map<string, { recent: number[]; base: number[]; recentOut: number[]; baseOut: number[] }>();
  for (const c of calls) {
    const g = groups.get(`${c.model} ${c.effort}`) ?? { recent: [], base: [], recentOut: [], baseOut: [] };
    (c.recent ? g.recent : g.base).push(Math.max(0, c.out - c.vis * (perChar.get(c.model) ?? 0.3)));
    (c.recent ? g.recentOut : g.baseOut).push(c.out);
    groups.set(`${c.model} ${c.effort}`, g);
  }
  const MIN = 20;
  const pct = (recent: number, base: number) => (base === 0 ? undefined : Math.round(((recent - base) / base) * 100));
  return Object.fromEntries(
    [...groups.entries()].map(([key, g]) => {
      const recent = Math.round(median(g.recent));
      const base = Math.round(median(g.base));
      const change = pct(recent, base);
      // When a model hides its thinking text, the self-calibrated per-character rate swallows the thinking and the estimate sits at 0 in both windows,
      // so it can never move; raw output tokens per call still drop when an effort's budget is cut, so a shift in either counts.
      const out = { recent: Math.round(median(g.recentOut)), baseline: Math.round(median(g.baseOut)) };
      const outChange = pct(out.recent, out.baseline);
      const enough = g.recent.length >= MIN && g.base.length >= MIN;
      // A few dozen estimated tokens swing by 100% on calibration noise alone, so a thinking shift counts only when it is also a real part of the output.
      const thinkMoved = Math.abs(recent - base) >= out.baseline / 5;
      const shifted = enough && [thinkMoved ? change : undefined, outChange].some((x) => x !== undefined && Math.abs(x) >= 33);
      return [
        key,
        {
          thinkTokensPerCall: { recent, baseline: base },
          outTokensPerCall: out,
          calls: { recent: g.recent.length, baseline: g.base.length },
          ...(change === undefined ? {} : { changePct: change }),
          ...(outChange === undefined ? {} : { outChangePct: outChange }),
          ...(shifted ? { shifted: true } : {}),
        },
      ];
    }),
  );
}

/** Per model over the last `days`: median and p90 time to first token, median output tokens per second, and how many calls were timed. */
export function speed(rows: UsageRow[], now = Date.now(), days = 7) {
  const from = now - days * 86_400_000;
  const by = new Map<string, { ttft: number[]; tps: number[] }>();
  for (const r of rows) {
    if (!(Date.parse(r.at) >= from) || !Array.isArray(r.calls)) continue;
    for (const c of r.calls) {
      if (c.ttftMs === undefined && c.tps === undefined) continue;
      const g = by.get(c.model) ?? { ttft: [], tps: [] };
      if (typeof c.ttftMs === "number") g.ttft.push(c.ttftMs);
      if (typeof c.tps === "number") g.tps.push(c.tps);
      by.set(c.model, g);
    }
  }
  const p90 = (xs: number[]) => (xs.length === 0 ? 0 : ([...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * 0.9))] as number));
  return Object.fromEntries(
    [...by.entries()].map(([model, g]) => [model, { calls: g.ttft.length, ttftMs: { p50: Math.round(median(g.ttft)), p90: Math.round(p90(g.ttft)) }, tps: { p50: Math.round(median(g.tps) * 10) / 10 } }]),
  );
}

/**
 * The prompt cache at the first model call of an agent run: tokens read from / written to the cache (creation1h: the part written with the one-hour TTL),
 * and a hash of the system prompt it was sent with.
 */
export type FirstCall = { read: number; creation: number; creation1h?: number; promptHash: string; toolsHash?: string };

/** Usage of one model call (the API's snake_case usage) as a FirstCall; toolsHash is a hash of the session's init tool list and MCP server status. */
export function firstCallOf(usage: unknown, promptHash: string, toolsHash?: string): FirstCall | undefined {
  if (typeof usage !== "object" || usage === null) return undefined;
  const u = usage as Record<string, unknown>;
  const byTtl = u["cache_creation"] as Record<string, unknown> | null | undefined;
  return { read: num(u["cache_read_input_tokens"]), creation: num(u["cache_creation_input_tokens"]), ...(byTtl ? { creation1h: num(byTtl["ephemeral_1h_input_tokens"]) } : {}), promptHash, ...(toolsHash === undefined ? {} : { toolsHash }) };
}

const CACHE_TTL_MS = 5 * 60_000;

/**
 * First-call cache misses of agent runs and their likely cause, in time order. A miss is a first call that wrote more to the cache than it read
 * (the session prefix was not cached). Cause: new-session (the run started a session: a new thread, a handoff, a fresh dispatch; there is no earlier prefix
 * to compare with), new-session-warm (the same, though another run had used the same agent and system prompt within the TTL: something outside the system
 * prompt, such as per-thread tool descriptions, keeps the prefix from being shared), prompt-changed (system prompt hash differs from the last run of the
 * session it resumed or forked: a config edit, or a restart that dropped the pinned prompt), ttl (more than 5 minutes since that run ended), unknown
 * otherwise. Rows from before the session field compare with the thread's previous run. sessionStarts: the runs that started a session, misses or not:
 * how many read a shared prefix (hits), and the latest ones, so a change of prefix or environment shows as a turn from read 0 to read > 0.
 */
export function cacheMisses(rows: UsageRow[], sinceMs = 0) {
  const last = new Map<string, { endMs: number; promptHash: string }>();
  const lastOfSession = new Map<string, { endMs: number; promptHash: string }>();
  const lastShared = new Map<string, { endMs: number; toolsHash?: string }>();
  const causes: Record<string, { misses: number; creation: number }> = {};
  let runs = 0;
  let misses = 0;
  const starts: { at: string; threadId: string; agent?: string; startedAt: string; read: number; creation: number; creation1h?: number; prompt: string; tools?: string }[] = [];
  const examples: { at: string; threadId: string; agent?: string; eventType?: string; cause: string; read: number; creation: number; gapMin?: number }[] = [];
  for (const r of [...rows].filter((r) => r.kind === "agent" && r.cache !== undefined && r.threadId !== undefined).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
    const c = r.cache!;
    const threadId = r.threadId!;
    const endMs = Date.parse(r.at);
    const startMs = endMs - r.durationMs;
    const from = r.session?.from;
    const prev = r.session === undefined ?last.get(threadId) : from === undefined ? undefined : (lastOfSession.get(from) ?? last.get(threadId));
    last.set(threadId, { endMs, promptHash: c.promptHash });
    if (r.session !== undefined) lastOfSession.set(r.session.id, { endMs, promptHash: c.promptHash });
    // Another thread's run with the same agent and system prompt shortly before: a new session should then have found the shared prefix warm.
    const shareKey = `${r.agent ?? ""}:${c.promptHash}`;
    const sharedEnd = lastShared.get(shareKey);
    lastShared.set(shareKey, { endMs, ...(c.toolsHash === undefined ? {} : { toolsHash: c.toolsHash }) });
    if (endMs < sinceMs) continue; // earlier rows only set the thread's previous run
    runs++;
    if (r.session !== undefined && from === undefined) starts.push({ at: r.at, threadId, ...(r.agent === undefined ? {} : { agent: r.agent }), startedAt: new Date(startMs).toISOString(), read: c.read, creation: c.creation, ...(c.creation1h === undefined ? {} : { creation1h: c.creation1h }), prompt: c.promptHash.slice(0, 6), ...(c.toolsHash === undefined ? {} : { tools: c.toolsHash.slice(0, 6) }) });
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
  return { runs, firstCallMisses: misses, missRate: runs === 0 ? 0 : Math.round((misses / runs) * 100) / 100, byCause: causes, recentMisses: examples.slice(-10), sessionStarts: { runs: starts.length, hits: starts.filter((s) => s.read > 0).length, recent: starts.slice(-40) } };
}

/** One ledger row: kind is what ran (agent: a thread turn; classifier), eventType the event an agent turn handled. */
export type UsageRow = { at: string; kind: "agent" | "classifier" | "front"; threadId?: string; eventType?: string; agent?: string } & RunStats;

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

type Totals = Pick<RunStats, "costUsd" | "models">;
const COUNTERS = ["input", "output", "cacheRead", "cacheCreation", "costUsd"] as const;

/** Whether totals can be a later reading of the same running counter as base: nothing in it went down. */
function continues(base: Totals, totals: Totals): boolean {
  return totals.costUsd >= base.costUsd && Object.entries(base.models).every(([model, b]) => {
    const t = totals.models[model];
    return t !== undefined && COUNTERS.every((k) => t[k] >= b[k]);
  });
}

/** Rows recorded before sessions were: a background fork of the thread's session, by the event type it was recorded under. */
const isFork = (r: UsageRow) => r.eventType === "btw" || /^(task|review):/.test(r.eventType ?? "");

/**
 * Agent rows with cost and tokens of that run alone. A resumed or forked session reports its running total, so adding rows up counted a session's
 * first turn once per later turn. The base is the last total of the session the run came from; when that is not on record (rows from before the
 * session field, a run cut before its result), the thread's last total before the run started, if the counters only grew since. A total below its
 * base restarted from zero and stands as it is. A cut run leaves no row, so its spend lands on the session's next one.
 */
export function perRun(rows: UsageRow[]): UsageRow[] {
  const bySession = new Map<string, Totals>();
  const byThread = new Map<string, { endMs: number; totals: Totals }[]>();
  return rows.map((r) => {
    if (r.kind !== "agent" || r.threadId === undefined) return r;
    const totals: Totals = { costUsd: r.costUsd, models: r.models };
    const endMs = Date.parse(r.at);
    const turns = byThread.get(r.threadId) ?? [];
    const fresh = r.session !== undefined && r.session.from === undefined;
    const base = fresh ? undefined : ((r.session?.from === undefined ? undefined : bySession.get(r.session.from)) ?? turns.findLast((t) => t.endMs <= endMs - r.durationMs)?.totals);
    if (r.session !== undefined) bySession.set(r.session.id, totals);
    if (!isFork(r)) byThread.set(r.threadId, [...turns.slice(-20), { endMs, totals }]);
    if (base === undefined || !continues(base, totals)) return r;
    const models: RunStats["models"] = {};
    for (const [model, t] of Object.entries(r.models)) {
      const b = base.models[model];
      const spent = b === undefined ? t : { input: t.input - b.input, output: t.output - b.output, cacheRead: t.cacheRead - b.cacheRead, cacheCreation: t.cacheCreation - b.cacheCreation, costUsd: t.costUsd - b.costUsd };
      if (COUNTERS.some((k) => spent[k] > 0)) models[model] = spent;
    }
    return { ...r, costUsd: r.costUsd - base.costUsd, models };
  });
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
    juice: juice(rows),
    speed: speed(rows),
    byDay: Object.fromEntries([...by.day.entries()].sort().map(([k, b]) => [k, round(b)])),
    byKind: table(by.kind),
    byModel: table(by.model),
    byEventType: table(by.eventType),
    topThreads: table(by.thread, 10),
    costliestRuns: [...recent].sort((a, b) => b.costUsd - a.costUsd).slice(0, 10).map((r) => ({ at: r.at, kind: r.kind, threadId: r.threadId, eventType: r.eventType, agent: r.agent, costUsd: Math.round(r.costUsd * 100) / 100, numTurns: r.numTurns, durationMs: r.durationMs })),
  };
}

/** Append-only usage.jsonl in the data dir: one row per model run (thread turns, the classifier, the front). */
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

  #rows(): UsageRow[] {
    return perRun((this.#file.read(() => {}) as UsageRow[]).filter((r) => typeof r.at === "string" && typeof r.costUsd === "number" && typeof r.models === "object" && r.models !== null));
  }

  summary(days: number, now = Date.now()): ReturnType<typeof summarize> {
    return summarize(this.#rows(), now - days * 86_400_000);
  }

  /** The juice groups ("model effort") flagged as shifted, for the drive tick: a computed alarm is only complete once it has a path to the user. */
  shiftedJuice(now = Date.now()): Record<string, ReturnType<typeof juice>[string]> {
    return Object.fromEntries(Object.entries(juice(this.#rows(), now)).filter(([, g]) => g.shifted === true));
  }
}
