import { stressSignature } from "../drive/stress-signature.ts";
import { JsonlFile } from "../durable/journal.ts";

/** One tool call of an agent run: which tool, how long, whether it threw (and the head of the error), the result's size (chars of text, number of images), code_run's sandbox usage, and the head of its input (inputPreview). */
export type ToolCallRow = { at: string; threadId?: string; tool: string; ms: number; ok: boolean; error?: string; sandbox?: unknown; chars?: number; images?: number; input?: string };

/** Tools whose input is never kept, even as a preview. */
const UNRECORDED_INPUT: ReadonlySet<string> = new Set(["secret_request", "mcp_login"]);
const TOKEN = /\b(?:sk-[\w-]{8,}|gh[pousr]_\w{8,}|xox[abpr]-[\w-]{8,}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]*|AKIA[0-9A-Z]{12,}|[A-Fa-f0-9]{40,})\b/g;

/** The head of a call's input for the ledger (so repeated hand work can be found later): 160 chars, credentials masked, none for secret tools. */
export function inputPreview(tool: string, args: unknown, max = 160): string | undefined {
  if (UNRECORDED_INPUT.has(tool) || args === undefined) return undefined;
  let text: string;
  try {
    text = typeof args === "string" ? args : JSON.stringify(args) ?? "";
  } catch {
    return undefined;
  }
  const masked = text.replace(TOKEN, "[secret]");
  return masked === "" || masked === "{}" ? undefined : masked.slice(0, max);
}

/**
 * Hand work the agent keeps redoing, the question "what do my agents keep doing by hand that should be a deterministic
 * tool?" (after Atel): runs of three tool calls that recur in at least two threads, and code_run inputs whose head repeats.
 */
export function repeatedWork(rows: ToolCallRow[]) {
  const byThread = new Map<string, string[]>();
  for (const r of rows) if (r.threadId !== undefined) byThread.set(r.threadId, [...(byThread.get(r.threadId) ?? []), r.tool]);
  const seqs = new Map<string, { count: number; threads: Set<string> }>();
  for (const [thread, tools] of byThread) {
    for (let i = 0; i + 3 <= tools.length; i++) {
      const run = tools.slice(i, i + 3);
      if (new Set(run).size === 1) continue; // the same tool thrice is a batch, not a procedure
      const key = run.join(" → ");
      const s = seqs.get(key) ?? { count: 0, threads: new Set<string>() };
      s.count++;
      s.threads.add(thread);
      seqs.set(key, s);
    }
  }
  const sequences = [...seqs.entries()].filter(([, s]) => s.threads.size >= 2).sort((a, b) => b[1].count - a[1].count).slice(0, 10).map(([sequence, s]) => ({ sequence, count: s.count, threads: s.threads.size }));
  const heads = new Map<string, number>();
  for (const r of rows) if (r.tool === "code_run" && r.input !== undefined) heads.set(r.input.slice(0, 60), (heads.get(r.input.slice(0, 60)) ?? 0) + 1);
  const codeRuns = [...heads.entries()].filter(([, n]) => n >= 3).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([head, count]) => ({ head, count }));
  return { sequences, codeRuns };
}

const pct = (sorted: number[], p: number) => (sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))]!);

/** The kinds of error among failed calls (same message but for ids, addresses and numbers), most frequent first, each with its count and latest case: the last few errors alone hide the one that keeps coming back. */
function commonErrors(failed: ToolCallRow[]) {
  const kinds = new Map<string, { count: number; last: ToolCallRow }>();
  for (const r of failed) {
    const kind = stressSignature((r.error ?? "").replace(/https?:\/\/[^\s"')]+/g, "<url>")).slice(0, 80);
    kinds.set(kind, { count: (kinds.get(kind)?.count ?? 0) + 1, last: r });
  }
  return [...kinds.values()].sort((a, b) => b.count - a.count || b.last.at.localeCompare(a.last.at)).slice(0, 3)
    .map(({ count, last }) => ({ count, at: last.at, threadId: last.threadId, error: last.error, ...(last.input === undefined ? {} : { input: last.input }) }));
}

/** Per tool since a time: calls, errors, retriesAfterError (same thread called it again right after it failed), p50/p95/max ms, result size (total and p95/max chars, from rows that recorded it) and the commonest errors; code_run's sandbox usage summed; the slowest calls with what they were given and how they failed; the tools whose results fill the context most. */
export function summarizeToolCalls(rows: ToolCallRow[], sinceMs: number) {
  const recent = rows.filter((r) => Date.parse(r.at) >= sinceMs);
  const by = new Map<string, ToolCallRow[]>();
  for (const r of recent) by.set(r.tool, [...(by.get(r.tool) ?? []), r]);
  // Retry after error: the thread's previous call was this same tool and it failed. A high count means
  // the schema or error message confuses the agent (it calls again instead of switching approach).
  const retries = new Map<string, number>();
  const lastByThread = new Map<string, ToolCallRow>();
  for (const r of recent) {
    if (r.threadId === undefined) continue;
    const prev = lastByThread.get(r.threadId);
    if (prev !== undefined && prev.tool === r.tool && !prev.ok) retries.set(r.tool, (retries.get(r.tool) ?? 0) + 1);
    lastByThread.set(r.threadId, r);
  }
  const tools = [...by.entries()]
    .map(([tool, list]) => {
      const ms = list.map((r) => r.ms).sort((a, b) => a - b);
      const errors = list.filter((r) => !r.ok);
      const chars = list.flatMap((r) => (typeof r.chars === "number" ? [r.chars] : [])).sort((a, b) => a - b);
      const size: { totalChars?: number; p95Chars?: number; maxChars?: number } = chars.length === 0 ? {} : { totalChars: chars.reduce((a, b) => a + b, 0), p95Chars: pct(chars, 0.95), maxChars: chars[chars.length - 1]! };
      const images = list.reduce((a, r) => a + (r.images ?? 0), 0);
      const retriesAfterError = retries.get(tool) ?? 0;
      return { tool, calls: list.length, errors: errors.length, ...(retriesAfterError === 0 ? {} : { retriesAfterError }), p50Ms: pct(ms, 0.5), p95Ms: pct(ms, 0.95), maxMs: ms[ms.length - 1] ?? 0, ...size, ...(images === 0 ? {} : { images }), ...(errors.length === 0 ? {} : { commonErrors: commonErrors(errors) }) };
    })
    .sort((a, b) => b.calls - a.calls);
  // Which tools put the most text into context (the field-mask / output-capping question).
  const largest = tools.filter((t) => t.totalChars !== undefined).sort((a, b) => (b.totalChars ?? 0) - (a.totalChars ?? 0)).slice(0, 10).map((t) => ({ tool: t.tool, calls: t.calls, totalChars: t.totalChars, p95Chars: t.p95Chars, maxChars: t.maxChars }));
  // code_run's sandbox (src/sandbox): usage is {cpuMs, calls, ioBytes}; a limit hit is a failure of that kind (cpu, time, memory, calls, io, error).
  const sandbox = { runs: 0, failed: 0, failedByKind: {} as Record<string, number>, toolCalls: 0, cpuMsTotal: 0, maxCpuMs: 0, maxIoBytes: 0 };
  for (const r of recent) {
    if (r.tool !== "code_run") continue;
    sandbox.runs++;
    const u = typeof r.sandbox === "object" && r.sandbox !== null ? (r.sandbox as Record<string, unknown>) : {};
    const n = (k: string) => (typeof u[k] === "number" ? (u[k] as number) : 0);
    if (!r.ok) {
      sandbox.failed++;
      const kind = typeof u["kind"] === "string" ? u["kind"] : "thrown";
      sandbox.failedByKind[kind] = (sandbox.failedByKind[kind] ?? 0) + 1;
    }
    sandbox.toolCalls += n("calls");
    sandbox.cpuMsTotal += n("cpuMs");
    sandbox.maxCpuMs = Math.max(sandbox.maxCpuMs, n("cpuMs"));
    sandbox.maxIoBytes = Math.max(sandbox.maxIoBytes, n("ioBytes"));
  }
  return {
    since: new Date(sinceMs).toISOString(),
    calls: recent.length,
    errors: recent.filter((r) => !r.ok).length,
    tools,
    largest,
    sandbox,
    repeats: repeatedWork(recent),
    slowest: [...recent].sort((a, b) => b.ms - a.ms).slice(0, 10).map((r) => ({ at: r.at, tool: r.tool, threadId: r.threadId, ms: r.ms, ok: r.ok, ...(r.input === undefined ? {} : { input: r.input }), ...(r.error === undefined ? {} : { error: r.error }) })),
  };
}

/** A wait a person would notice. */
const FELT_MS = 20_000;
const FELT_DAYS = 7;
/** Successful calls needed before a tool has a usual time. */
const FELT_MIN_CALLS = 5;

export type ToolUsual = { calls: number; totalMs: number; p50Ms: number };

/** Per tool since a time: calls and time spent on all of them, and the median of the successful ones (0 while there are too few). */
export function usualTimes(rows: ToolCallRow[], sinceMs: number): Map<string, ToolUsual> {
  const by = new Map<string, ToolCallRow[]>();
  for (const r of rows) {
    if (Date.parse(r.at) < sinceMs) continue;
    const list = by.get(r.tool);
    if (list === undefined) by.set(r.tool, [r]);
    else list.push(r);
  }
  return new Map([...by].map(([tool, list]) => {
    const ok = list.filter((r) => r.ok).map((r) => r.ms).sort((a, b) => a - b);
    return [tool, { calls: list.length, totalMs: list.reduce((a, r) => a + r.ms, 0), p50Ms: ok.length < FELT_MIN_CALLS ? 0 : pct(ok, 0.5) }];
  }));
}

/**
 * The reaction to one action: a model does not feel waiting, so a slow call says what it cost and what the tool has cost
 * lately, and a call far quicker than a usually slow tool says so too. Cost only, never whether the work was good: an
 * agent scored on cost alone would drop its checks first.
 */
export function feltCost(tool: string, ms: number, usual: ToolUsual | undefined): string | undefined {
  const sec = (n: number) => `${Math.round(n / 1000)}s`;
  if (ms >= FELT_MS) {
    const total = usual === undefined ? "" : ` · last ${FELT_DAYS} days: ${usual.calls} calls, ${Math.round(usual.totalMs / 60_000)} min in all${usual.p50Ms > 0 ? `, usually ${sec(usual.p50Ms)}` : ""}`;
    return `[cost] ${tool} took ${sec(ms)}${total}`;
  }
  if (usual !== undefined && usual.p50Ms >= FELT_MS && ms <= usual.p50Ms / 2) return `[cost] ${tool} took ${sec(ms)}, usually ${sec(usual.p50Ms)}: if it did the whole job, what you did differently is worth keeping`;
  return undefined;
}

/** Append-only tool-calls.jsonl in the data dir: one row per tool call an agent made. */
export class ToolCallLedger {
  readonly #file: JsonlFile;
  #usual: { at: number; byTool: Map<string, ToolUsual> } | undefined;

  constructor(file: string) {
    this.#file = new JsonlFile(file);
  }

  record(row: Omit<ToolCallRow, "at">): void {
    this.#file.append({ ...row, at: new Date().toISOString() });
  }

  #rows(): ToolCallRow[] {
    return (this.#file.read(() => {}) as ToolCallRow[]).filter((r) => typeof r.at === "string" && typeof r.tool === "string" && typeof r.ms === "number");
  }

  summary(days: number, now = Date.now()): ReturnType<typeof summarizeToolCalls> {
    return summarizeToolCalls(this.#rows(), now - days * 86_400_000);
  }

  /** The [cost] line of a call that just ended (feltCost); the usual times are read again at most every 10 minutes. */
  felt(tool: string, ms: number, now = Date.now()): string | undefined {
    if (this.#usual === undefined || now - this.#usual.at > 600_000) this.#usual = { at: now, byTool: usualTimes(this.#rows(), now - FELT_DAYS * 86_400_000) };
    return feltCost(tool, ms, this.#usual.byTool.get(tool));
  }
}
