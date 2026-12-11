import { createSdkMcpServer, query, tool } from "@anthropic-ai/claude-agent-sdk";
import { mkdirSync } from "node:fs";
import { JsonlFile } from "../durable/journal.ts";
import { statsOf, type RunStats } from "../observers/usage-ledger.ts";
import type { Event } from "../orchestrator/event.ts";
import type { TranscriptEntry } from "../memory/transcript.ts";
import { sdkEnv, type AgentTools } from "../threads/agent-thread.ts";
import { toolCatalog, toolResult, type ToolDeps } from "../threads/tools.ts";

/**
 * The message annotator: before a user's chat message reaches the thread's agent, a separate read-only agent looks for the
 * context the session does not hold (other threads, shared memory, Jira) and writes down the likely intent, the references it
 * found, what is ambiguous and what it had to assume. The original message is never rewritten (fusion, not rewriting).
 * shadow: the annotation is only logged (annotations.jsonl), so it can be judged against the real conversation before it is
 * trusted; inject: it rides on the prompt under the message, marked as a guess.
 */
export type AnnotateMode = "off" | "shadow" | "inject";
export type AnnotateConfig = { mode: AnnotateMode; model: string; minChars: number; timeoutMs: number };
export const ANNOTATE_DEFAULTS: AnnotateConfig = { mode: "shadow", model: "sonnet", minChars: 8, timeoutMs: 8_000 };
/** In shadow mode nobody waits, so the run gets this long and the log shows how long it really takes. */
const SHADOW_TIMEOUT_MS = 60_000;

export type Annotation = {
  intent: string;
  references: { what: string; source: string; detail: string }[];
  ambiguities: string[];
  assumptions: string[];
  confidence: number;
};

const CHAT_TYPES = new Set(["telegram.message", "webchat.message"]);
const READ_ONLY = new Set(["recall", "jira_search", "jira_info", "jira_show", "jira_comments"]);

/** The text of a chat message worth annotating, or undefined (other event types, stickers, files only, short replies). */
export function annotatable(event: Pick<Event, "type" | "payload">, minChars: number): string | undefined {
  if (!CHAT_TYPES.has(event.type)) return undefined;
  const text = typeof event.payload === "object" && event.payload !== null ? (event.payload as { text?: unknown }).text : undefined;
  if (typeof text !== "string") return undefined;
  const trimmed = text.trim();
  return [...trimmed].length >= minChars ? trimmed : undefined;
}

const SCHEMA = {
  type: "object",
  properties: {
    intent: { type: "string" },
    references: { type: "array", items: { type: "object", properties: { what: { type: "string" }, source: { type: "string" }, detail: { type: "string" } }, required: ["what", "source", "detail"], additionalProperties: false } },
    ambiguities: { type: "array", items: { type: "string" } },
    assumptions: { type: "array", items: { type: "string" } },
    confidence: { type: "number" },
  },
  required: ["intent", "references", "ambiguities", "assumptions", "confidence"],
  additionalProperties: false,
} as const;

export const ANNOTATOR_PROMPT = `너는 메시지 해석기다. 사용자가 개인 비서 rhobot에게 보낸 채팅 메시지 하나를 받아, 메인 agent가 답하기 전에 알아 두면 좋을 숨은 맥락을 찾는다. 답하거나 행동하지 않는다.

- 최근 대화는 메인 agent도 이미 안다. 네 값어치는 그 밖의 맥락이다: 다른 스레드의 대화(recall에 all_threads), 공유 메모리(recall에 source memory), Jira 카드(jira_search, jira_info).
- 메시지의 지시어("그거", "아까 그", "저번에"), 고유명사, 카드 키, 사람 이름을 실마리로 2~5번 안에 찾는다. 짧게 끝낸다.
- 찾은 것만 references에 적는다. source는 출처(예: recall thread:<id>, memory:<path>, jira:<key>), detail은 한두 문장 요지다. 못 찾았으면 비운다.
- intent는 사용자가 원하는 것을 한 문장으로 쓴다. 원문을 고쳐 쓰지 말고 해석만 한다.
- ambiguities는 답이 갈릴 만큼 모호한 점만, assumptions는 네가 근거 없이 채운 가정만 적는다. 지어내지 않는다.
- confidence는 intent가 맞을 확률(0~1)이다.`;

const NO = (): never => {
  throw new Error("not available to the annotator");
};
const NO_TOOLS: AgentTools = { handoff: NO, exit: NO, startMessage: NO, sendMessage: NO, sendFile: NO, react: NO, sendSticker: NO, schedule: NO, listSchedules: NO, cancelSchedule: NO, listThreads: NO, requestInput: NO, requestDecision: NO, showUi: NO };

function parseAnnotation(value: unknown): Annotation {
  if (typeof value === "string") value = JSON.parse(value);
  if (typeof value !== "object" || value === null) throw new Error("annotation is not an object");
  const v = value as Record<string, unknown>;
  const strings = (x: unknown) => (Array.isArray(x) ? x.filter((s): s is string => typeof s === "string") : []);
  const refs = Array.isArray(v["references"]) ? v["references"].filter((r): r is Record<string, unknown> => typeof r === "object" && r !== null) : [];
  return {
    intent: typeof v["intent"] === "string" ? v["intent"] : "",
    references: refs.map((r) => ({ what: String(r["what"] ?? ""), source: String(r["source"] ?? ""), detail: String(r["detail"] ?? "") })),
    ambiguities: strings(v["ambiguities"]),
    assumptions: strings(v["assumptions"]),
    confidence: typeof v["confidence"] === "number" ? Math.max(0, Math.min(1, v["confidence"])) : 0,
  };
}

/** The block that rides under the message in inject mode. */
export function renderAnnotation(a: Annotation): string {
  const lines = ["[해석 — 별도 agent의 추정이다. 원문과 어긋나면 원문을 따르고, 모호한 점이 할 일을 바꾸면 되묻는다]", `의도: ${a.intent} (확신 ${Math.round(a.confidence * 100)}%)`];
  for (const r of a.references) lines.push(`관련 맥락: ${r.what} — ${r.detail} (${r.source})`);
  if (a.ambiguities.length > 0) lines.push(`모호한 점: ${a.ambiguities.join(" / ")}`);
  if (a.assumptions.length > 0) lines.push(`채운 가정: ${a.assumptions.join(" / ")}`);
  return lines.join("\n");
}

export type AnnotatorRun = (input: { threadId: string; text: string; recent: TranscriptEntry[]; timeoutMs: number }) => Promise<Annotation>;

/** One read-only Agent SDK run with a json_schema answer; aborted after timeoutMs. */
export function claudeAnnotatorRun(options: { oauthToken: string; model: () => string; cwd: string; deps: Pick<ToolDeps, "memory" | "transcript" | "jira">; onStats?: (stats: RunStats, threadId: string) => void }): AnnotatorRun {
  return async ({ threadId, text, recent, timeoutMs }) => {
    mkdirSync(options.cwd, { recursive: true });
    const catalog = toolCatalog({ tools: NO_TOOLS, deps: options.deps, threadId }).filter((t) => READ_ONLY.has(t.name));
    const server = createSdkMcpServer({ name: "annotator", tools: catalog.map((t) => tool(t.name, t.description, t.shape, async (args) => toolResult(() => t.run(args)))) });
    const history = recent.map((e) => `${e.at} ${e.direction === "in" ? "사용자/이벤트" : "rhobot"} (${e.type}): ${e.text.slice(0, 500)}`).join("\n");
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    try {
      const stream = query({
        prompt: `지금: ${new Date().toISOString()}\n이 스레드: ${threadId}\n\n최근 대화(오래된 것부터):\n${history || "(없음)"}\n\n새 메시지:\n${text}`,
        options: {
          model: options.model(),
          systemPrompt: { type: "custom", prompt: ANNOTATOR_PROMPT },
          mcpServers: { annotator: server },
          tools: [],
          allowedTools: catalog.map((t) => `mcp__annotator__${t.name}`),
          permissionMode: "dontAsk",
          settingSources: [],
          maxTurns: 12,
          persistSession: false,
          cwd: options.cwd,
          abortController: abort,
          outputFormat: { type: "json_schema", schema: SCHEMA as unknown as Record<string, unknown> },
          env: sdkEnv(options.oauthToken),
        },
      });
      for await (const message of stream) {
        if (message.type !== "result") continue;
        const stats = statsOf(message);
        if (stats !== undefined) options.onStats?.(stats, threadId);
        if (message.subtype !== "success" || message.is_error) throw new Error(`annotator failed (${message.subtype})`);
        return parseAnnotation(message.structured_output ?? message.result);
      }
      throw new Error("annotator ended without a result");
    } finally {
      clearTimeout(timer);
    }
  };
}

export const PREFETCH_PROMPT = `너는 메시지 해석기다. 사용자가 개인 비서 rhobot에게 보낸 채팅 메시지 하나와, 코드가 미리 찾아 둔 자료(다른 스레드 대화, 공유 메모리, Jira 카드)를 받는다. 메인 agent가 답하기 전에 알아 두면 좋을 숨은 맥락을 정리한다. 답하거나 행동하지 않는다.

- 최근 대화는 메인 agent도 이미 안다. 네 값어치는 찾아 둔 자료 중 이 메시지와 실제로 이어지는 것이다. 단어만 겹치는 자료는 버린다.
- references에는 자료에 있는 것만 적는다. source는 출처(예: recall thread:<id>, memory:<path>, jira:<key>), detail은 한두 문장 요지다. 이어지는 게 없으면 비운다.
- intent는 사용자가 원하는 것을 한 문장으로 쓴다. 원문을 고쳐 쓰지 말고 해석만 한다.
- ambiguities는 답이 갈릴 만큼 모호한 점만, assumptions는 네가 근거 없이 채운 가정만 적는다. 지어내지 않는다.
- confidence는 intent가 맞을 확률(0~1)이다.`;

const JIRA_KEY = /\b[A-Z][A-Z0-9]+-\d+\b/g;
const STOPWORDS = new Set(["그거", "그게", "이거", "저거", "근데", "그럼", "그리고", "지금", "아까", "저번에", "이제", "혹시", "있어", "없어", "해줘", "해봐", "하자", "어떻게", "뭐야", "같은데", "같아"]);

/** The clues a message gives for a deterministic lookup: Jira keys, the longest content words, and whether it points back ("그거"). */
export function messageClues(text: string): { keys: string[]; words: string[]; deictic: boolean } {
  const keys = [...new Set(text.match(JIRA_KEY) ?? [])].slice(0, 3);
  const words = [...new Set(text.split(/[^\p{L}\p{N}_./-]+/u).map((w) => w.replace(/[.,/-]+$/, "").replace(/(?<=\p{L}{2})(?:에서|으로|이랑|한테|까지|부터|은|는|이|가|을|를|에|도|로|와|과|의|만|랑)$/u, "")).filter((w) => [...w].length >= 2 && !STOPWORDS.has(w) && !keys.includes(w)))]
    .sort((a, b) => [...b].length - [...a].length)
    .slice(0, 3);
  return { keys, words, deictic: /그거|그게|아까|저번|전에 말한|그 (?:글|건|카드|스레드)/.test(text) };
}

const clip = (value: unknown, max: number) => {
  const s = typeof value === "string" ? value : JSON.stringify(value);
  return s.length > max ? `${s.slice(0, max)}…` : s;
};

/**
 * The fast variant: the code runs the lookups in parallel from the message's clues, then one tool-less json call reads them. Aims
 * at the inject time limit the agent loop misses (its serial search round trips); it cannot follow a second-hop reference.
 */
export function prefetchAnnotatorRun(options: { oauthToken: string; model: () => string; cwd: string; deps: Pick<ToolDeps, "memory" | "transcript" | "jira">; onStats?: (stats: RunStats, threadId: string) => void }): AnnotatorRun {
  return async ({ threadId, text, recent, timeoutMs }) => {
    mkdirSync(options.cwd, { recursive: true });
    const catalog = new Map(toolCatalog({ tools: NO_TOOLS, deps: options.deps, threadId }).filter((t) => READ_ONLY.has(t.name)).map((t) => [t.name, t]));
    const clues = messageClues(text);
    const lookups: { label: string; run: () => unknown }[] = [];
    const recall = catalog.get("recall");
    if (recall !== undefined) {
      lookups.push({ label: "memory search", run: () => recall.run({ source: "memory", query: [...clues.keys, ...clues.words].join(" ") || text.slice(0, 120), limit: 5 }) });
      for (const w of clues.words) lookups.push({ label: `다른 스레드 대화 "${w}"`, run: () => recall.run({ all_threads: true, query: w, limit: 4 }) });
      if (clues.deictic) lookups.push({ label: "모든 스레드의 최근 대화", run: () => recall.run({ all_threads: true, limit: 8 }) });
    }
    const info = catalog.get("jira_info");
    if (info !== undefined) for (const key of clues.keys) lookups.push({ label: `jira ${key}`, run: () => info.run({ key }) });
    const found = await Promise.allSettled(lookups.map(async (l) => ({ label: l.label, value: await l.run() })));
    const material = found
      .map((r, i) => (r.status === "fulfilled" ? `## ${r.value.label}\n${clip(r.value.value, 1500)}` : `## ${lookups[i]?.label} (실패)`))
      .join("\n\n");
    const history = recent.map((e) => `${e.at} ${e.direction === "in" ? "사용자/이벤트" : "rhobot"} (${e.type}): ${e.text.slice(0, 500)}`).join("\n");
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    try {
      const stream = query({
        prompt: `지금: ${new Date().toISOString()}\n이 스레드: ${threadId}\n\n최근 대화(오래된 것부터):\n${history || "(없음)"}\n\n찾아 둔 자료:\n${material || "(없음)"}\n\n새 메시지:\n${text}`,
        options: {
          model: options.model(),
          systemPrompt: { type: "custom", prompt: PREFETCH_PROMPT },
          tools: [],
          permissionMode: "dontAsk",
          settingSources: [],
          maxTurns: 3,
          persistSession: false,
          cwd: options.cwd,
          abortController: abort,
          outputFormat: { type: "json_schema", schema: SCHEMA as unknown as Record<string, unknown> },
          env: sdkEnv(options.oauthToken),
        },
      });
      for await (const message of stream) {
        if (message.type !== "result") continue;
        const stats = statsOf(message);
        if (stats !== undefined) options.onStats?.(stats, threadId);
        if (message.subtype !== "success" || message.is_error) throw new Error(`annotator (prefetch) failed (${message.subtype})`);
        return parseAnnotation(message.structured_output ?? message.result);
      }
      throw new Error("annotator (prefetch) ended without a result");
    } finally {
      clearTimeout(timer);
    }
  };
}

export type Annotator = {
  /**
   * Called by the thread handler for every event it runs. shadow: starts the run in the background and returns undefined at
   * once; inject: waits up to timeoutMs and returns the block to append, or undefined (skipped, failed or late).
   */
  forPrompt(threadId: string, event: Event): Promise<string | undefined>;
};

/** Wires the config (re-read on every call), the transcript for recent turns and the shadow log. */
export function createAnnotator(options: {
  config: () => AnnotateConfig;
  run: AnnotatorRun;
  /** Other ways to annotate, run beside run in shadow mode only and logged under their variant name, to be compared before one replaces it. */
  shadowAlso?: { variant: string; run: AnnotatorRun }[];
  recent: (threadId: string, excludeEventId: string) => TranscriptEntry[];
  logFile: string;
  log: (message: string) => void;
}): Annotator {
  const file = new JsonlFile(options.logFile);
  const attempt = async (threadId: string, event: Event, text: string, mode: AnnotateMode, timeoutMs: number, variant = "loop", run = options.run): Promise<Annotation | undefined> => {
    const started = Date.now();
    try {
      const annotation = await run({ threadId, text, recent: options.recent(threadId, event.id), timeoutMs });
      file.append({ at: new Date().toISOString(), threadId, eventId: event.id, mode, variant, ms: Date.now() - started, text, annotation });
      return annotation;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      file.append({ at: new Date().toISOString(), threadId, eventId: event.id, mode, variant, ms: Date.now() - started, text, error: reason });
      options.log(`annotator ${event.id} (${variant}): ${reason}`);
      return undefined;
    }
  };
  return {
    async forPrompt(threadId, event) {
      const config = options.config();
      if (config.mode === "off") return undefined;
      const text = annotatable(event, config.minChars);
      if (text === undefined) return undefined;
      if (config.mode === "shadow") {
        void attempt(threadId, event, text, "shadow", Math.max(config.timeoutMs, SHADOW_TIMEOUT_MS));
        for (const other of options.shadowAlso ?? []) void attempt(threadId, event, text, "shadow", Math.max(config.timeoutMs, SHADOW_TIMEOUT_MS), other.variant, other.run);
        return undefined;
      }
      const annotation = await attempt(threadId, event, text, "inject", config.timeoutMs);
      return annotation === undefined ? undefined : renderAnnotation(annotation);
    },
  };
}

type LogRow = { at?: string; ms?: number; error?: string; variant?: string };

function summarizeRows(rows: LogRow[], timeoutMs: number) {
  const ms = rows.map((r) => r.ms ?? 0).sort((a, b) => a - b);
  const pct = (p: number) => (ms.length === 0 ? 0 : (ms[Math.min(ms.length - 1, Math.floor(p * ms.length))] as number));
  return { runs: rows.length, errors: rows.filter((r) => r.error !== undefined).length, ms: { p50: pct(0.5), p90: pct(0.9), max: ms.at(-1) ?? 0 }, overTimeout: ms.filter((m) => m > timeoutMs).length, timeoutMs };
}

/** The shadow log since a time: runs, errors, run time (p50, p90, max) and how many ran past timeoutMs, for the agent loop (rows without a variant) and per variant. */
export function summarizeAnnotations(logFile: string, sinceMs: number, timeoutMs: number) {
  const rows = (new JsonlFile(logFile).read(() => {}) as LogRow[]).filter((r) => typeof r.at === "string" && Date.parse(r.at) >= sinceMs);
  const variants = [...new Set(rows.map((r) => r.variant ?? "loop"))];
  return { ...summarizeRows(rows.filter((r) => (r.variant ?? "loop") === "loop"), timeoutMs), byVariant: Object.fromEntries(variants.map((v) => [v, summarizeRows(rows.filter((r) => (r.variant ?? "loop") === v), timeoutMs)])) };
}

/** Validates the annotate section of settings.json over the defaults; throws with the file and path of the first problem. */
export function parseAnnotate(file: string, json: unknown): AnnotateConfig {
  if (json === undefined) return { ...ANNOTATE_DEFAULTS };
  if (typeof json !== "object" || json === null || Array.isArray(json)) throw new Error(`${file}: "annotate" must be an object`);
  const a = json as Record<string, unknown>;
  const mode = a["mode"] ?? ANNOTATE_DEFAULTS.mode;
  if (mode !== "off" && mode !== "shadow" && mode !== "inject") throw new Error(`${file}: "annotate.mode" must be "off", "shadow" or "inject"`);
  const model = a["model"] ?? ANNOTATE_DEFAULTS.model;
  if (typeof model !== "string" || model === "") throw new Error(`${file}: "annotate.model" must be a non-empty string`);
  const minChars = a["minChars"] ?? ANNOTATE_DEFAULTS.minChars;
  if (typeof minChars !== "number" || !Number.isInteger(minChars) || minChars < 0) throw new Error(`${file}: "annotate.minChars" must be a whole number`);
  const timeoutMs = a["timeoutMs"] ?? ANNOTATE_DEFAULTS.timeoutMs;
  if (typeof timeoutMs !== "number" || !(timeoutMs > 0)) throw new Error(`${file}: "annotate.timeoutMs" must be a number above 0`);
  return { mode, model, minChars, timeoutMs };
}
