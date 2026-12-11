import { query } from "@anthropic-ai/claude-agent-sdk";
import { JsonlFile } from "../durable/journal.ts";
import type { Initiative, Outcome } from "../drive/drive.ts";
import type { RecallQuery, TranscriptEntry } from "../memory/transcript.ts";
import type { ChoiceAnswer, Criteria } from "../router/router.ts";
import { sdkEnv } from "../threads/agent-thread.ts";
import { statsOf, type RunStats } from "../observers/usage-ledger.ts";

/**
 * Batch feedback classification with the router's decision model (jev, or Claude when the router runs on Claude): many small
 * choice questions in one call, cheap enough to run on a timer.
 * - initiatives: an unsolicited message the user answered in words (not with a button) gets its outcome (accepted, edited,
 *   rejected, stop) from that answer; no answer is left to the 48h "ignored" rule.
 * - annotations: each shadow annotation is graded against what followed in the conversation (was the intent right, were the
 *   assumptions made up, did the references help), so the shadow week can be judged by numbers.
 * Every verdict is logged (feedback-classified.jsonl); the log doubles as the "already done" memory.
 */

export type BatchQuestion = { id: string; instructions: string; criteria: Criteria };
/** One call: the shared state and every question; answers by question id (a missing or invalid answer is left out). */
export type BatchClassifier = (state: unknown, questions: BatchQuestion[]) => Promise<Record<string, ChoiceAnswer>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Keeps only the answers that name one of their question's labels. */
export function parseBatchAnswers(answers: unknown, questions: BatchQuestion[]): Record<string, ChoiceAnswer> {
  const out: Record<string, ChoiceAnswer> = {};
  if (!isRecord(answers)) return out;
  for (const q of questions) {
    const a = answers[q.id];
    const choice = typeof a === "string" ? a : isRecord(a) && typeof a["choice"] === "string" ? a["choice"] : undefined;
    if (choice === undefined || !Object.keys(q.criteria).includes(choice)) continue;
    const answer: ChoiceAnswer = { choice };
    if (isRecord(a) && typeof a["confidence"] === "number") answer.confidence = a["confidence"];
    out[q.id] = answer;
  }
  return out;
}

/** The jev SystemOne API: one request carries every question (type choice) over one state. */
export function jevBatch(options: { baseUrl: string; apiKey: string; model: string; fetch?: typeof globalThis.fetch }): BatchClassifier {
  return async (state, questions) => {
    const url = `${options.baseUrl.replace(/\/+$/, "")}/v1/systemone`;
    const response = await (options.fetch ?? fetch)(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${options.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ state, model: options.model, questions: Object.fromEntries(questions.map((q) => [q.id, { type: "choice", instructions: q.instructions, criteria: q.criteria }])) }),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`jev POST ${url} -> ${response.status} ${response.statusText}: ${text}`);
    const body: unknown = JSON.parse(text);
    return parseBatchAnswers(isRecord(body) ? body["answers"] : undefined, questions);
  };
}

/** Claude fallback: one query whose json_schema answer has one enum property per question. */
export function claudeBatch(options: { model: string; oauthToken: string; onStats?: (stats: RunStats) => void }): BatchClassifier {
  return async (state, questions) => {
    const schema = { type: "object", properties: Object.fromEntries(questions.map((q) => [q.id, { type: "string", enum: Object.keys(q.criteria) }])), required: questions.map((q) => q.id), additionalProperties: false };
    const stream = query({
      prompt: `state:\n${JSON.stringify(state, null, 2)}\n\nquestions:\n${JSON.stringify(Object.fromEntries(questions.map((q) => [q.id, { instructions: q.instructions, criteria: q.criteria }])), null, 2)}`,
      options: {
        model: options.model,
        systemPrompt: { type: "custom", prompt: "너는 분류기다. 질문마다 state에서 해당 항목을 보고 criteria의 라벨 중 가장 맞는 하나를 고른다. 근거가 약하면 '판단 불가' 성격의 라벨을 고른다." },
        maxTurns: 3,
        tools: [],
        settingSources: [],
        persistSession: false,
        outputFormat: { type: "json_schema", schema },
        env: sdkEnv(options.oauthToken),
      },
    });
    for await (const message of stream) {
      if (message.type !== "result") continue;
      const stats = statsOf(message);
      if (stats !== undefined) options.onStats?.(stats);
      if (message.subtype !== "success" || message.is_error) throw new Error(`claude classifier failed (${message.subtype})`);
      const raw = message.structured_output ?? (typeof message.result === "string" ? JSON.parse(message.result) : undefined);
      return parseBatchAnswers(raw, questions);
    }
    throw new Error("claude classifier ended without a result");
  };
}

// ---- questions

const REPLY_TYPES = new Set(["telegram.message", "webchat.message", "user.input", "user.decision"]);
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

export const INITIATIVE_CRITERIA: Criteria = {
  accepted: "사용자가 그 제안·알림을 받아들였다: 고맙다, 좋다, 그대로 해 달라고 했거나 그 내용으로 바로 이어 갔다",
  edited: "받아들이되 고치거나 조건을 달았다: 방향·범위·시점을 바꿔서 하라고 했다",
  rejected: "필요 없다, 틀렸다, 이미 했다, 쓸모없다고 했다",
  stop: "이런 종류의 메시지 자체를 그만 보내라, 하지 마라고 했다",
  unclear: "답이 그 개입과 상관없거나 어느 쪽인지 판단할 수 없다",
};
const OUTCOME_OF: Record<string, Outcome> = { accepted: "accepted", edited: "edited", rejected: "rejected", stop: "stop" };

export const INTENT_CRITERIA: Criteria = {
  correct: "해석기의 intent가 사용자가 실제로 원한 것(이어진 대화로 드러난 것)과 맞다",
  partial: "방향은 맞지만 빠졌거나 넘친 부분이 있다",
  wrong: "사용자가 원한 것과 다르다",
  unclear: "이어진 대화만으로는 판단할 수 없다",
};
export const ASSUMPTION_CRITERIA: Criteria = {
  grounded: "채운 가정이 이어진 대화나 references로 뒷받침되거나 맞았다",
  fabricated: "채운 가정 중 근거 없이 지어냈거나 틀린 것이 있다",
  unclear: "판단할 수 없다",
};
export const USEFUL_CRITERIA: Criteria = {
  useful: "references나 ambiguities 중 메인 agent의 답에 실제로 쓰였거나 썼으면 답이 나아졌을 것이 있다",
  neutral: "있어도 없어도 같았다(메인 agent가 이미 알던 것뿐이거나 비어 있다)",
  misleading: "따랐다면 답이 나빠졌을 내용이 있다",
};

export type AnnotationRecord = { at: string; threadId: string; eventId: string; variant?: string; text: string; annotation?: { intent: string; references: unknown[]; ambiguities: string[]; assumptions: string[]; confidence: number } };

export type ClassifiedRecord =
  | { kind: "initiative"; at: string; id: string; lastReply: string; choice: string; confidence?: number; applied: boolean }
  | { kind: "annotation"; at: string; eventId: string; threadId: string; variant?: string; intent?: string; assumptions?: string; usefulness?: string };

/** One annotation per event and way of annotating: the agent loop ("loop", also rows from before variants) keys by the event id alone. */
const annotationKey = (r: { eventId: string; variant?: string }) => (r.variant === undefined || r.variant === "loop" ? r.eventId : `${r.eventId}#${r.variant}`);

export type FeedbackClassifierOptions = {
  classify: BatchClassifier;
  /** Visible initiatives still without an outcome, old enough to have been answered. */
  unanswered: () => Initiative[];
  record: (id: string, outcome: Outcome) => void;
  transcript: { search(q: RecallQuery): TranscriptEntry[] };
  annotationsFile: string;
  logFile: string;
  /** An initiative verdict below this confidence is logged but not applied; stop needs STOP_CONFIDENCE. */
  minConfidence?: number;
  now?: () => number;
  log?: (message: string) => void;
};

/** Counts of the classifier's verdicts since a time, read from its log. */
export function summarizeClassified(logFile: string, sinceMs: number) {
  const rows = (new JsonlFile(logFile).read(() => {}) as Partial<ClassifiedRecord>[]).filter((r) => typeof r.at === "string" && Date.parse(r.at) >= sinceMs);
  const count = (values: (string | undefined)[]) => values.reduce<Record<string, number>>((acc, v) => (v === undefined ? acc : { ...acc, [v]: (acc[v] ?? 0) + 1 }), {});
  const initiatives = rows.filter((r): r is Extract<ClassifiedRecord, { kind: "initiative" }> => r.kind === "initiative");
  const all = rows.filter((r): r is Extract<ClassifiedRecord, { kind: "annotation" }> => r.kind === "annotation");
  const grade = (list: typeof all) => ({ total: list.length, intent: count(list.map((r) => r.intent)), assumptions: count(list.map((r) => r.assumptions)), usefulness: count(list.map((r) => r.usefulness)) });
  const variantOf = (r: { variant?: string }) => r.variant ?? "loop";
  const variants = [...new Set(all.map(variantOf))];
  return {
    initiatives: { total: initiatives.length, applied: initiatives.filter((r) => r.applied).length, choice: count(initiatives.map((r) => r.choice)) },
    annotations: { ...grade(all.filter((r) => variantOf(r) === "loop")), byVariant: Object.fromEntries(variants.map((v) => [v, grade(all.filter((r) => variantOf(r) === v))])) },
  };
}

const BATCH = 10;
const STOP_CONFIDENCE = 0.85;
/** An annotation is graded once this much of the conversation after it has had time to happen. */
const ANNOTATION_SETTLE_MS = 30 * 60_000;
const ANNOTATION_MAX_AGE_MS = 14 * 86_400_000;

export class FeedbackClassifier {
  readonly #o: FeedbackClassifierOptions;
  readonly #file: JsonlFile;
  readonly #now: () => number;
  readonly #log: (message: string) => void;
  /** initiative id → the last reply event already classified; annotation event ids already graded. */
  readonly #initiativeSeen = new Map<string, string>();
  readonly #annotationSeen = new Set<string>();
  #running = false;

  constructor(options: FeedbackClassifierOptions) {
    this.#o = options;
    this.#file = new JsonlFile(options.logFile);
    this.#now = options.now ?? Date.now;
    this.#log = options.log ?? ((message) => console.error(message));
    for (const r of this.#file.read(this.#log) as Partial<ClassifiedRecord>[]) {
      if (r.kind === "initiative" && typeof r.id === "string" && typeof r.lastReply === "string") this.#initiativeSeen.set(r.id, r.lastReply);
      else if (r.kind === "annotation" && typeof r.eventId === "string") this.#annotationSeen.add(annotationKey({ eventId: r.eventId, ...(typeof r.variant === "string" ? { variant: r.variant } : {}) }));
    }
  }

  /** One pass over both queues; overlapping calls are skipped. Returns how many items were classified. */
  async run(): Promise<{ initiatives: number; annotations: number }> {
    if (this.#running) return { initiatives: 0, annotations: 0 };
    this.#running = true;
    try {
      const initiatives = await this.#initiatives().catch((error: unknown) => (this.#log(`feedback classifier (initiatives): ${error instanceof Error ? error.message : String(error)}`), 0));
      const annotations = await this.#annotations().catch((error: unknown) => (this.#log(`feedback classifier (annotations): ${error instanceof Error ? error.message : String(error)}`), 0));
      return { initiatives, annotations };
    } finally {
      this.#running = false;
    }
  }

  async #initiatives(): Promise<number> {
    const items: { i: Initiative; replies: TranscriptEntry[] }[] = [];
    for (const i of this.#o.unanswered()) {
      const after = this.#o.transcript.search({ threadId: i.threadId, since: new Date(i.at).toISOString(), limit: 100 }).reverse();
      const replies = after.filter((e) => e.direction === "in" && REPLY_TYPES.has(e.type)).slice(0, 5);
      const last = replies.at(-1);
      if (last === undefined || this.#initiativeSeen.get(i.id) === last.eventId) continue;
      items.push({ i, replies });
    }
    let done = 0;
    for (let k = 0; k < items.length; k += BATCH) {
      const chunk = items.slice(k, k + BATCH);
      const state = { kind: "rhobot이 먼저 보낸 메시지(개입)와 그 뒤 사용자의 답", items: Object.fromEntries(chunk.map(({ i, replies }) => [i.id, { category: i.category, mode: i.mode, what: i.what, why: i.why, sentAt: new Date(i.at).toISOString(), replies: replies.map((r) => ({ at: r.at, text: clip(r.text, 600) })) }])) };
      const questions = chunk.map(({ i }) => ({ id: `i_${i.id}`, instructions: `state.items["${i.id}"]: rhobot이 먼저 보낸 개입(what)에 사용자가 replies로 어떻게 반응했는지 고른다. replies가 다른 얘기면 unclear.`, criteria: INITIATIVE_CRITERIA }));
      const answers = await this.#o.classify(state, questions);
      for (const { i, replies } of chunk) {
        const a = answers[`i_${i.id}`];
        if (a === undefined) continue;
        const outcome = OUTCOME_OF[a.choice];
        const need = outcome === "stop" ? STOP_CONFIDENCE : (this.#o.minConfidence ?? 0.7);
        const applied = outcome !== undefined && (a.confidence ?? 1) >= need;
        if (applied) this.#o.record(i.id, outcome);
        const lastReply = replies.at(-1)?.eventId ?? "";
        this.#file.append({ kind: "initiative", at: new Date(this.#now()).toISOString(), id: i.id, lastReply, choice: a.choice, ...(a.confidence === undefined ? {} : { confidence: a.confidence }), applied } satisfies ClassifiedRecord);
        this.#initiativeSeen.set(i.id, lastReply);
        done++;
      }
    }
    return done;
  }

  async #annotations(): Promise<number> {
    const now = this.#now();
    const pending = (new JsonlFile(this.#o.annotationsFile).read(() => {}) as AnnotationRecord[]).filter((r) => {
      if (r.annotation === undefined || typeof r.eventId !== "string" || this.#annotationSeen.has(annotationKey(r))) return false;
      const age = now - Date.parse(r.at);
      return age >= ANNOTATION_SETTLE_MS && age < ANNOTATION_MAX_AGE_MS;
    });
    let done = 0;
    for (let k = 0; k < pending.length; k += BATCH) {
      const chunk = pending.slice(k, k + BATCH);
      const followUps = chunk.map((r) => {
        const around = this.#o.transcript.search({ threadId: r.threadId, around: r.eventId, radius: 10 });
        const at = around.findIndex((e) => e.eventId === r.eventId);
        return around.slice(at + 1).filter((e) => e.eventId !== r.eventId).map((e) => ({ who: e.direction === "in" ? "사용자/이벤트" : "rhobot", type: e.type, text: clip(e.text, 500) }));
      });
      const state = { kind: "별도 해석기가 사용자 메시지에 붙인 해석(annotation)과, 그 뒤 실제로 이어진 대화(followUp)", items: Object.fromEntries(chunk.map((r, n) => [`a${n}`, { message: r.text, annotation: r.annotation, followUp: followUps[n] }])) };
      const questions: BatchQuestion[] = [];
      chunk.forEach((r, n) => {
        questions.push({ id: `a${n}_intent`, instructions: `state.items["a${n}"]: annotation.intent가 followUp에 드러난 사용자의 실제 의도와 맞는지.`, criteria: INTENT_CRITERIA });
        if ((r.annotation?.assumptions.length ?? 0) > 0) questions.push({ id: `a${n}_assume`, instructions: `state.items["a${n}"]: annotation.assumptions(해석기가 근거 없이 채운 가정)가 맞았는지.`, criteria: ASSUMPTION_CRITERIA });
        questions.push({ id: `a${n}_useful`, instructions: `state.items["a${n}"]: annotation의 references와 ambiguities가 메인 agent(rhobot)의 답에 도움이 됐거나 됐을지.`, criteria: USEFUL_CRITERIA });
      });
      const answers = await this.#o.classify(state, questions);
      chunk.forEach((r, n) => {
        const pick = (q: string) => answers[`a${n}_${q}`]?.choice;
        if (pick("intent") === undefined && pick("useful") === undefined) return;
        const record: ClassifiedRecord = { kind: "annotation", at: new Date(now).toISOString(), eventId: r.eventId, threadId: r.threadId, ...(typeof r.variant === "string" && r.variant !== "loop" ? { variant: r.variant } : {}) };
        const intent = pick("intent"), assumptions = pick("assume"), usefulness = pick("useful");
        if (intent !== undefined) record.intent = intent;
        if (assumptions !== undefined) record.assumptions = assumptions;
        if (usefulness !== undefined) record.usefulness = usefulness;
        this.#file.append(record);
        this.#annotationSeen.add(annotationKey(r));
        done++;
      });
    }
    return done;
  }
}
