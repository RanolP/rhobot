import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { ChoiceAnswer, ChoiceRequest, Criteria, Router } from "./router.ts";
import type { Event } from "../orchestrator/event.ts";

/**
 * Record and replay of routing. Every router.choose (event placement and agent.choose) is written with its full input
 * (state, criteria), answer, reason, error and time; every orchestrator dispatch is written with the branch that placed the
 * event (via) and its destination. A recorded choice can be re-run against the live router, or against other instructions,
 * to tell a prompt problem from a code problem: the input is the recorded one, so the replay does not depend on today's threads.
 */

/** How the orchestrator placed an event: recorded destination after a restart, a pipeline rule, the event's target, its threadId, or the router. */
export type DispatchVia = "replay" | "rule" | "notice" | "target" | "threadId" | "router" | "front";

export type ChooseRecord = {
  kind: "choose";
  id: string;
  at: string;
  /** The state event's id: the routed event's id, or <event>.agent / <thread>.<ms>.agent for agent.choose. */
  stateId: string;
  stateType: string;
  state: Event;
  criteria: Criteria;
  choice?: string;
  reason?: string;
  confidence?: number;
  error?: string;
  ms: number;
};

export type DispatchRecord = {
  kind: "dispatch";
  id: string;
  at: string;
  eventId: string;
  type: string;
  source: string;
  via: DispatchVia;
  destination: string;
  /** Present when the router's answer could not be used (unknown label, failure) and the fallback took over. */
  note?: string;
};

/**
 * A teacher's label on a router choice (SKILL-KD style): the worker thread that received the event judged the router (the
 * student) wrong and says where it should have gone. Labels are the training set route_eval distills a prompt patch against.
 */
export type LabelRecord = {
  kind: "label";
  id: string;
  at: string;
  /** Absent when a code rule placed the event and no router ran: such a label is for fixing the rule, not the prompt. */
  chooseId?: string;
  stateId: string;
  recorded?: string;
  expected: string;
  why: string;
  by: string;
};

export type RouteRecord = ChooseRecord | DispatchRecord | LabelRecord;

/**
 * What a teacher's label says about ref (a routed event's id or a choose record's id): the router's latest choice for it or,
 * when a code rule placed the event (the main conversation), that placement. Throws when ref was never placed or expected is no destination.
 */
export function labelOf(records: readonly RouteRecord[], input: { ref: string; expected: string; why: string }): Omit<LabelRecord, "id" | "at" | "by"> {
  const { ref, expected, why } = input;
  const chooses = records.filter((r): r is ChooseRecord => r.kind === "choose");
  const record = chooses.find((r) => r.id === ref) ?? chooses.findLast((r) => r.stateId === ref);
  if (record) {
    if (!(expected in record.criteria)) throw new Error(`expected must be one of the options the router saw: ${Object.keys(record.criteria).join(", ")}`);
    return { kind: "label", chooseId: record.id, stateId: record.stateId, ...(record.choice === undefined ? {} : { recorded: record.choice }), expected, why };
  }
  const placed = records.find((r): r is DispatchRecord => r.kind === "dispatch" && r.eventId === ref);
  if (!placed) throw new Error(`no placement recorded for ${ref}: give the routed event's id (the eventId this thread received) or a choose record id from route_log`);
  if (!/^(thread:[\w-]+|새 스레드|Null)$/.test(expected)) throw new Error("expected must be thread:<id>, 새 스레드 or Null");
  return { kind: "label", stateId: ref, recorded: placed.destination, expected, why };
}

const KEEP_DAYS = 14;

/** Per-day JSONL files under dir (YYYY-MM-DD.jsonl, UTC); files older than KEEP_DAYS are removed on the first write of a day. */
export class RouteLog {
  readonly #dir: string;
  readonly #now: () => number;
  #pruned = "";
  #seq = 0;

  constructor(dir: string, now: () => number = Date.now) {
    this.#dir = dir;
    this.#now = now;
  }

  #day(ms: number): string {
    return new Date(ms).toISOString().slice(0, 10);
  }

  nextId(): string {
    return `r${this.#now().toString(36)}${(this.#seq++).toString(36)}`;
  }

  append(record: RouteRecord): void {
    mkdirSync(this.#dir, { recursive: true });
    const day = this.#day(Date.parse(record.at));
    if (this.#pruned !== day) {
      this.#pruned = day;
      const oldest = this.#day(this.#now() - KEEP_DAYS * 86_400_000);
      for (const name of readdirSync(this.#dir)) if (name.endsWith(".jsonl") && name.slice(0, 10) < oldest) unlinkSync(join(this.#dir, name));
    }
    appendFileSync(join(this.#dir, `${day}.jsonl`), `${JSON.stringify(record)}\n`);
  }

  /** Every record, oldest first; a broken line is skipped. */
  read(): RouteRecord[] {
    if (!existsSync(this.#dir)) return [];
    const out: RouteRecord[] = [];
    for (const name of readdirSync(this.#dir).filter((n) => n.endsWith(".jsonl")).sort()) {
      for (const line of readFileSync(join(this.#dir, name), "utf8").split("\n")) {
        if (line.trim() === "") continue;
        try {
          out.push(JSON.parse(line) as RouteRecord);
        } catch {
          // a torn last line after a crash
        }
      }
    }
    return out;
  }

  get(id: string): RouteRecord | undefined {
    return this.read().find((r) => r.id === id);
  }
}

/** A router that writes every choose to the log; the answer and errors pass through unchanged, a log failure never fails routing. */
export class RecordingRouter implements Router {
  readonly #inner: Router;
  readonly #log: RouteLog;
  readonly #warn: (message: string) => void;

  constructor(inner: Router, log: RouteLog, warn: (message: string) => void = (m) => console.error(m)) {
    this.#inner = inner;
    this.#log = log;
    this.#warn = warn;
  }

  async choose(request: ChoiceRequest): Promise<ChoiceAnswer> {
    const started = Date.now();
    const base = { kind: "choose" as const, id: this.#log.nextId(), at: new Date(started).toISOString(), stateId: request.state.id, stateType: request.state.type, state: request.state, criteria: request.criteria };
    const write = (rest: Partial<ChooseRecord>) => {
      try {
        this.#log.append({ ...base, ...rest, ms: Date.now() - started });
      } catch (error) {
        this.#warn(`route log: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    try {
      const answer = await this.#inner.choose(request);
      write({ choice: answer.choice, ...(answer.reason === undefined ? {} : { reason: answer.reason }), ...(answer.confidence === undefined ? {} : { confidence: answer.confidence }) });
      return answer;
    } catch (error) {
      write({ error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }
}

/** One line of text a reader recognises the event by: a message's text, a batch's member types, or the type alone. */
export function stateGist(state: Event): string {
  const payload = state.payload as Record<string, unknown> | undefined;
  if (state.type === "batch" && Array.isArray(payload?.["events"])) {
    return `batch of ${(payload["events"] as Event[]).map((e) => `${e.type}${gistText(e.payload)}`).join(", ")}`.slice(0, 300);
  }
  if (state.type === "agent.choose") {
    const opening = payload?.["event"] as Event | undefined;
    return opening ? `agent for ${opening.type}${gistText(opening.payload)}` : `reassign: ${String(payload?.["need"] ?? "").slice(0, 200)}`;
  }
  return `${state.type}${gistText(payload)}`.slice(0, 300);
}

function gistText(payload: unknown): string {
  if (typeof payload !== "object" || payload === null) return "";
  const p = payload as Record<string, unknown>;
  const text = typeof p["text"] === "string" ? p["text"] : typeof p["title"] === "string" ? p["title"] : typeof p["summary"] === "string" ? p["summary"] : undefined;
  return text === undefined || text === "" ? "" : ` "${text.replace(/\s+/g, " ").slice(0, 120)}"`;
}

/** Compact view for listing: no full state or criteria, the option labels only. */
export function summarize(record: RouteRecord): Record<string, unknown> {
  if (record.kind === "label") return { ...record };
  if (record.kind === "dispatch") return { id: record.id, at: record.at, kind: "dispatch", eventId: record.eventId, type: record.type, source: record.source, via: record.via, destination: record.destination, ...(record.note === undefined ? {} : { note: record.note }) };
  return {
    id: record.id,
    at: record.at,
    kind: "choose",
    stateId: record.stateId,
    gist: stateGist(record.state),
    options: Object.keys(record.criteria),
    ...(record.choice === undefined ? {} : { choice: record.choice }),
    ...(record.reason === undefined ? {} : { reason: record.reason }),
    ...(record.error === undefined ? {} : { error: record.error }),
    ms: record.ms,
  };
}

export type ReplayResult = {
  id: string;
  recorded: { choice?: string; reason?: string; error?: string };
  runs: ({ choice: string; reason?: string; ms: number } | { error: string; ms: number })[];
  /** Runs that gave the recorded choice, out of the runs that answered. */
  agree: string;
  instructions: "live" | "override";
};

export type EvalResult = {
  instructions: "live" | "override";
  /** Labeled mistakes the router now routes to the teacher's expected destination. */
  fixed: string;
  /** Unlabeled recent choices (taken as right) the router still routes the same way. */
  kept: string;
  cases: { id: string; set: "label" | "regression"; gist: string; want: string; got?: string; error?: string; ok: boolean }[];
};

/**
 * Teacher-student check of a routing prompt: every labeled choose (latest label per choose wins) should now give the
 * label's expected destination, and a sample of recent unlabeled, answered chooses should keep their recorded choice.
 * One run each; every run is a real model call, so the sets are capped.
 */
export async function evaluate(records: readonly RouteRecord[], router: Router, instructions: "live" | "override", caps: { labels: number; regressions: number }): Promise<EvalResult> {
  const chooses = new Map(records.filter((r): r is ChooseRecord => r.kind === "choose").map((r) => [r.id, r]));
  const labels = new Map<string, LabelRecord>();
  for (const r of records) if (r.kind === "label" && r.chooseId !== undefined) labels.set(r.chooseId, r);
  const labelCases = [...labels].reverse().slice(0, caps.labels).flatMap(([chooseId, l]) => {
    const c = chooses.get(chooseId);
    return c ? [{ record: c, want: l.expected, set: "label" as const }] : [];
  });
  const regressionCases = [...chooses.values()]
    .filter((c) => !labels.has(c.id) && c.choice !== undefined && c.error === undefined && c.stateType !== "agent.choose")
    .reverse()
    .slice(0, caps.regressions)
    .map((c) => ({ record: c, want: c.choice as string, set: "regression" as const }));
  const cases: EvalResult["cases"] = [];
  for (const { record, want, set } of [...labelCases, ...regressionCases]) {
    const gist = stateGist(record.state).slice(0, 160);
    try {
      const answer = await router.choose({ state: record.state, criteria: record.criteria });
      cases.push({ id: record.id, set, gist, want, got: answer.choice, ok: answer.choice === want });
    } catch (error) {
      cases.push({ id: record.id, set, gist, want, error: error instanceof Error ? error.message : String(error), ok: false });
    }
  }
  const score = (set: "label" | "regression") => {
    const s = cases.filter((c) => c.set === set);
    return `${s.filter((c) => c.ok).length}/${s.length}`;
  };
  return { instructions, fixed: score("label"), kept: score("regression"), cases };
}

/**
 * Re-runs a recorded choose with its recorded input. router: the live router, or one built with other instructions
 * (a prompt being tried). times: repeated runs show whether the choice is stable or a coin flip.
 */
export async function replay(record: ChooseRecord, router: Router, times: number, instructions: "live" | "override"): Promise<ReplayResult> {
  const runs: ReplayResult["runs"] = [];
  for (let i = 0; i < times; i++) {
    const started = Date.now();
    try {
      const answer = await router.choose({ state: record.state, criteria: record.criteria });
      runs.push({ choice: answer.choice, ...(answer.reason === undefined ? {} : { reason: answer.reason }), ms: Date.now() - started });
    } catch (error) {
      runs.push({ error: error instanceof Error ? error.message : String(error), ms: Date.now() - started });
    }
  }
  const answered = runs.filter((r): r is { choice: string; ms: number } => "choice" in r);
  return {
    id: record.id,
    recorded: { ...(record.choice === undefined ? {} : { choice: record.choice }), ...(record.reason === undefined ? {} : { reason: record.reason }), ...(record.error === undefined ? {} : { error: record.error }) },
    runs,
    agree: `${answered.filter((r) => r.choice === record.choice).length}/${answered.length}`,
    instructions,
  };
}
