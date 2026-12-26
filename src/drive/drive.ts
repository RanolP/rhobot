import { randomUUID } from "node:crypto";
import { JsonlFile } from "../durable/journal.ts";
import { kst, nextCron, parseAt, parseDuration } from "../scheduler/scheduler.ts";
import type { InterfaceRef } from "../orchestrator/event.ts";
import type { Rule } from "../orchestrator/pipeline.ts";

/**
 * rhobot's initiative ("drive"): what makes it act without being asked, and what holds it back.
 *
 * - Agenda: intentions that outlive a turn (prospective memory). An item may fall due (agenda.due event to its thread) and expire.
 * - Ledger: every unsolicited intervention and how the user took it; per category it yields a trust score that is lost faster
 *   than it is earned, and a "stop" mutes the category for a while.
 * - Gate: whether a candidate intervention beats staying silent now (need × value against interruption, risk and the value of
 *   waiting), and at which mode: silent, prepare, ask, suggest or execute. prepare is the middle ground the proactive-agent
 *   literature keeps finding (HALO arXiv:2610.39086: premature/excessive help is the main failure; Proactivity-Gym
 *   arXiv:2609.37267: users accept work done while they are away but reject interruptions): do the work quietly now, show it
 *   at the next moment the user is around.
 * - Tick: a cron (weekdays by default) that wakes a musing turn with a digest of all of the above, outside quiet hours.
 * - Prepare: a second cron inside quiet hours ("sleep time") that wakes a turn to do that quiet work without messaging anyone.
 */

export const DRIVE_SOURCE = "Drive";
export const DRIVE_TICK = "drive.tick";
export const DRIVE_PREPARE = "drive.prepare";
export const AGENDA_DUE = "agenda.due";
/** A work boundary with prepared work waiting (Drive.boundary): the moment to bring prepare results out. */
export const DRIVE_BOUNDARY = "drive.boundary";
/** A conversation counts as over this long after the user's last message. */
const BOUNDARY_IDLE_MS = 20 * 60_000;
/** After a deploy finished, before its boundary (its own report goes out first). */
const BOUNDARY_DEPLOY_MS = 3 * 60_000;
/** At most one boundary per this long: boundaries are for prepared work, not a stream of nudges. */
const BOUNDARY_GAP_MS = 2 * 3_600_000;
/** Idle thinking: raised when nothing has run for this long (and at most once per this long). */
export const DRIVE_IDLE = "drive.idle";
export const IDLE_AFTER_MS = 3 * 60_000;
/**
 * Quiet-hours backoff cap: while the user sleeps, each idle raised doubles the wait before the next (3, 6, 12, 24, 48, 60 min),
 * since nothing new arrives overnight and every run re-reads the same agenda into the same wait verdicts on a fresh cache.
 * The streak resets once quiet hours end.
 */
export const IDLE_QUIET_MAX_MS = 60 * 60_000;
/**
 * Daytime backoff cap: idles raised back to back with nothing new in between (no user message, no finished deploy) double
 * the wait too, but only up to this (3, 6, 12, 24 min): over half the daytime idle runs found nothing to do (2026-12-07).
 * A user message or a finished deploy brings new work and resets the streak to the 3-minute pace.
 */
export const IDLE_DAY_MAX_MS = 24 * 60_000;
const IDLE_CHECK_MS = 30_000;

export const DRIVES = ["closure", "anticipation", "curiosity", "competence"] as const;
export type DriveKind = (typeof DRIVES)[number];
export const MODES = ["silent", "prepare", "ask", "suggest", "execute"] as const;
export type Mode = (typeof MODES)[number];
export const OUTCOMES = ["accepted", "edited", "ignored", "rejected", "stop", "missed"] as const;
export type Outcome = (typeof OUTCOMES)[number];

export type DriveConfig = {
  enabled: boolean;
  /** Musing tick (Asia/Seoul cron). */
  tickCron: string;
  /** Sleep-time preparation tick (Asia/Seoul cron, meant for quiet hours; "" turns it off). It never messages the user. */
  prepareCron: string;
  /** Hours [start, end) in Asia/Seoul with no unsolicited messages unless urgent; start > end wraps midnight. */
  quietHours: [number, number];
  /** Unsolicited interventions per day (Asia/Seoul) before only urgent ones pass. */
  dailyCap: number;
};

export const DRIVE_DEFAULTS: DriveConfig = { enabled: true, tickCron: "10 9,13,18 * * 1-5", prepareCron: "30 5 * * 1-5", quietHours: [22, 9], dailyCap: 5 };
/** need × value at or above this is worth preparing quietly when it may not be raised now. */
export const PREPARE_MIN = 0.3;
/** Modes that reach the user (count against the daily cap, turn into "ignored" when unanswered). */
const visible = (mode: Mode) => mode !== "silent" && mode !== "prepare";

export type AgendaItem = {
  id: string;
  threadId: string;
  drive: DriveKind;
  what: string;
  why: string;
  createdAt: number;
  due?: number;
  expires?: number;
  /** due already raised its agenda.due event. */
  fired?: boolean;
  status: "open" | "done" | "dropped";
  note?: string;
  /** Prospective memory (Pro-Memory, arXiv:2611.05731): when it becomes actionable, besides or instead of a due time. Absent = no condition. */
  condition?: string;
  /** Notify threshold (OpenAI dots' responsibilities: "only when a new bug hits more than 3 users"): a check of this item
   * tells the user only when what it found meets this; below it, evidence is added silently. Absent = the usual gate. */
  notifyIf?: string;
  /** once (default): retired when acted on; recurring: stays open after acting. */
  occurrence?: "once" | "recurring";
  /** Supporting observations (memory paths, event ids, links); only ever extended. */
  evidence?: string[];
  /** The latest judgment from agendaAssess. */
  lastVerdict?: { verdict: Verdict; note?: string; at: number };
  /** How many times it was judged wait (a NOW/LATER call that went LATER; Proactivity-Gym arXiv:2609.37267). */
  deferrals?: number;
  /** Eisenhower-style scores, 0-1 (AutoBuddy-Bench arXiv:2611.12393: urgency, impact, effort). */
  urgency?: number;
  impact?: number;
  effort?: number;
  /** A rhobot change (code, config, skill) that waits on nothing outside: a drive.tick builds it instead of keeping it. */
  implementable?: boolean;
  /** When a user's words last brought it to mind (Drive.comesToMind). */
  recalledAt?: number;
};

export type AgendaScores = Partial<Pick<AgendaItem, "urgency" | "impact" | "effort" | "implementable">>;

/** Priority from the Eisenhower scores: urgent and important first, cheap breaks ties. Unscored counts as 0.5 each. */
export function agendaPriority(i: Pick<AgendaItem, "urgency" | "impact" | "effort">): number {
  const u = i.urgency ?? 0.5;
  const m = i.impact ?? 0.5;
  const e = i.effort ?? 0.5;
  return Math.round(((u + m) / 2) * (1 - 0.4 * e) * 100) / 100;
}

/**
 * Forgetting: an item left alone fades from the digest, halving every FADE_HALF_MS since it was last worked on. It lowers how
 * easily the item comes up, never deletes it (Oblivion, EMNLP 2026). A wait is a deferral, not work, so it does not refresh.
 */
export const FADE_HALF_MS = 7 * 86_400_000;
const touchedAt = (i: AgendaItem): number => (i.lastVerdict === undefined || i.lastVerdict.verdict === "wait" ? i.createdAt : i.lastVerdict.at);
const vividness = (i: AgendaItem, now: number): number => agendaPriority(i) * 0.5 ** (Math.max(0, now - touchedAt(i)) / FADE_HALF_MS);

/** Sudden recall (Drive.comesToMind): only an item left alone this long can come back, and the same one not again within the gap. */
export const RECALL_IDLE_MS = 86_400_000;
export const RECALL_GAP_MS = 3 * 86_400_000;
/** A cue needs this many different rare words in common: with two, the 13 real recalls that were traced were all chance, and a wrong thought costs more than none. */
const RECALL_WORDS = 3;
/** Text the user pasted or forwarded is not their own words; it ends at the closing tag with its own id, not at one it quotes. */
const PASTED = /<pasted_content\b([^>]*)>[\s\S]*?(?:<\/pasted_content\1>|$)/g;
const RECALL_TEXT_MAX = 600;
const FILLER = /^(이거|그거|저거|이게|그게|저게|이런|그런|저런|이렇|그렇|저렇|지금|그냥|근데|그리고|다시|하나|어떻|어떤|있|없|하는|하면|해줘|되는|같은|내가|네가|우리|the|and|for|https?|www|com)/;
const cueWords = (text: string): string[] => [...words(text.replace(/https?:\/\/\S+/g, " "))].filter((w) => !FILLER.test(w) && !/^\d+$/.test(w));
/** Korean words carry endings (배포 / 배포하면), so one may begin the other; the rest must be equal. */
const sameWord = (a: string, b: string): boolean => a === b || (/^[가-힣]+$/.test(a + b) && (a.startsWith(b) || b.startsWith(a)));

export const VERDICTS = ["act", "observe", "wait", "satisfied", "invalidated"] as const;
export type Verdict = (typeof VERDICTS)[number];

/**
 * situation: what the user was doing when rhobot stepped in (or stayed silent). Coco (Deep Personalization, arXiv:2611.13457)
 * found that intervention preferences are situated, not per kind ("help while filling a TODO, stay out while auditing"), so the
 * gate matches a new situation against past ones and shows their outcomes as contrastive precedents.
 */
export type Initiative = { id: string; threadId: string; category: string; mode: Mode; what: string; why: string; at: number; situation?: string; outcome?: Outcome; outcomeAt?: number };

/** A past initiative whose situation resembles the one at hand, with how the user took it. */
export type Precedent = { id: string; category: string; mode: Mode; what: string; situation?: string; outcome: Outcome; at: string; similarity: number };
/** The tick digest's reported list covers initiatives sent to the user in this many days, at most REPORTED_MAX lines. */
export const REPORTED_DAYS = 7;
export const REPORTED_MAX = 20;
/** The digest shows at most this many agenda items and implementable ones, each text clipped to DIGEST_TEXT_MAX characters. */
export const DIGEST_AGENDA_MAX = 30;
export const DIGEST_IMPLEMENTABLE_MAX = 5;
export const DIGEST_TEXT_MAX = 160;
const clip = (text: string): string => (text.length > DIGEST_TEXT_MAX ? `${text.slice(0, DIGEST_TEXT_MAX - 1)}…` : text);
/** Overlap of two-letter pieces (Jaccard) at or above this makes a past initiative a precedent. */
export const PRECEDENT_MIN = 0.2;
/** Situated trust needs at least this many precedents before it moves the gate. */
export const SITUATED_MIN = 2;

const words = (text: string): Set<string> => new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2));
/** Two-letter pieces of each word: Korean particles and endings change the word, not most of its pieces. */
const pieces = (text: string): Set<string> => new Set([...words(text)].flatMap((w) => Array.from({ length: w.length - 1 }, (_, n) => w.slice(n, n + 2))));
function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let both = 0;
  for (const w of a) if (b.has(w)) both++;
  return both / (a.size + b.size - both);
}

type Record =
  | { kind: "agenda"; item: AgendaItem }
  | { kind: "agenda.fired"; id: string; at: number }
  | { kind: "agenda.closed"; id: string; status: "done" | "dropped"; note?: string; at: number }
  | { kind: "agenda.assessed"; id: string; verdict: Verdict; note?: string; evidence?: string[]; at: number; scores?: AgendaScores }
  | { kind: "agenda.recalled"; id: string; words: string[]; at: number }
  | { kind: "initiative"; initiative: Initiative }
  | { kind: "outcome"; id: string; outcome: Outcome; at: number }
  | { kind: "dial"; level: number; note?: string; at: number }
  /** A drive.boundary raised, with each offered item's signature: kept so a restart (every deploy) neither resets the gap nor re-offers the same items. */
  | { kind: "boundary"; at: number; offered: { [id: string]: number } };

/** The user's frequency dial (Meta Muse): -2 only urgent, -1 fewer, 0 the configured default, 1 more, 2 much more. */
export const DIAL_LEVELS = [-2, -1, 0, 1, 2] as const;
const DIAL_CAP: { readonly [level: string]: number } ={ "-2": 0, "-1": 0.5, "0": 1, "1": 1.5, "2": 2 };

/** How each outcome moves trust: losing it is faster than earning it; a missed need is evidence of too little initiative. */
export const TRUST_STEP: { [o in Outcome]: number } = { accepted: 0.1, edited: 0.05, missed: 0.1, ignored: -0.05, rejected: -0.2, stop: -0.4 };
export const TRUST_START = 0.5;
/** An initiative without an outcome after this long counts as ignored. */
export const IGNORED_AFTER_MS = 48 * 3_600_000;
export const MUTE_MS = 7 * 86_400_000;
export const EXECUTE_TRUST = 0.75;

const KST_MS = 9 * 3_600_000;
const hourKst = (ms: number) => new Date(ms + KST_MS).getUTCHours();
const dayKst = (ms: number) => new Date(ms + KST_MS).toISOString().slice(0, 10);
const clamp = (x: number) => Math.min(1, Math.max(0, x));

export function inQuietHours([start, end]: [number, number], ms: number): boolean {
  const h = hourKst(ms);
  return start === end ? false : start < end ? h >= start && h < end : h >= start || h < end;
}

/** A due or expiry given as an ISO datetime (Asia/Seoul when zone-less) or a duration from now (10m, 2d). */
export function parseWhen(text: string, now: number): number {
  return /^(\d+[smhd])+$/.test(text) ? now + parseDuration(text) : parseAt(text);
}

export type GateInput = {
  category: string;
  /** Probability (0-1) that the user actually needs this. */
  pNeed: number;
  /** How much it helps if needed (0-1). */
  value: number;
  /** Whether the action can be undone cheaply. */
  reversible: boolean;
  /** Late is much worse than now (deadline today, failure in progress): passes quiet hours and the daily cap. */
  urgent?: boolean;
  /** What the user is doing right now (a line); matched against past initiatives' situations for precedents and situated trust. */
  situation?: string;
};

export type GateVerdict = { mode: Mode; advantage: number; trust: number; reasons: string[]; precedents?: Precedent[] };

export type DriveOptions = {
  /** JSONL file in the state dir; agenda and ledger are rebuilt from it at construction. */
  file: string;
  config: DriveConfig;
  now?: () => number;
  /** An agenda item fell due. Called before the fired record, so a crash repeats rather than loses it. */
  due: (item: AgendaItem) => void;
  /** The musing tick fell due (outside quiet hours, mayTick allowing): raise the drive.tick event with this digest. */
  tick?: (digest: Digest) => void;
  /**
   * Idle thinking (a brain does not stop while awake): no turn has run for IDLE_AFTER_MS and mayIdle allows (quota
   * left at this pace), so raise drive.idle; the turn it opens does one piece of work and exits, and the loop raises the next.
   */
  idle?: (input: { digest: Digest; quiet: boolean }) => void;
  /** Whether any thread has a turn running or an event queued. */
  busy?: () => boolean;
  /** Whether idle work may start now (quota pace slack, the 5-hour window not near its limit). */
  mayIdle?: () => boolean;
  /** The sleep-time preparation tick fell due (mayTick allowing): raise the drive.prepare event with this digest. */
  prepare?: (digest: Digest) => void;
  /** Consulted before a tick or a prepare: false skips it (e.g. the 5-hour quota is high). */
  mayTick?: () => boolean;
  /**
   * The user reached a work boundary (a conversation went quiet, a deploy finished) while prepared work waits: raise the
   * drive.boundary event with it, so prepared results come out when an interruption costs least, not mid-task.
   */
  boundary?: (input: { kind: string; prepared: { id: string; what: string; evidence?: string[] }[] }) => void;
  log?: (message: string) => void;
};

export type Digest = ReturnType<Drive["status"]>;

/**
 * What a digest says apart from the clock (now, each item's age): two digests with the same key need not both reach a thread.
 * The reused idle thread got the full skill procedure and digest every 3 minutes, so each no-op idle turn re-read a context
 * grown by ~15KB per turn ($5-6 per two-call turn on 2026-12-07).
 */
export function digestKey(digest: Digest): string {
  const { now: _now, ...rest } = digest as Digest & { now?: unknown };
  const agenda = (rest as { agenda?: unknown }).agenda;
  return JSON.stringify({ ...rest, agenda: Array.isArray(agenda) ? agenda.map((item) => (item !== null && typeof item === "object" ? { ...(item as { [key: string]: unknown }), ageHours: undefined } : item)) : agenda });
}

/**
 * The drive.idle payload for a thread that already got one: the procedure and the digest go only when they changed since the
 * last idle event that reached the same thread; otherwise a marker says they are as before (recall finds them after a compaction).
 */
export function idlePayload<T extends { [key: string]: unknown }>(base: T, skill: { skill?: string; procedure?: string; skillError?: string }, digest: Digest, seen: { procedure?: string; digestKey: string } | undefined): { [key: string]: unknown } {
  const key = digestKey(digest);
  const sameProcedure = seen !== undefined && skill.procedure !== undefined && seen.procedure === skill.procedure;
  const sameDigest = seen !== undefined && seen.digestKey === key;
  return {
    ...base,
    ...(sameProcedure ? { skill: skill.skill, procedure: "unchanged: as in the previous drive.idle of this thread" } : skill),
    digest: sameDigest ? { now: (digest as { now?: unknown }).now, unchanged: "agenda, trust and recent are as in the previous drive.idle of this thread" } : digest,
  };
}

/**
 * A drive event with no open thread to go to (every tick; an agenda item whose thread closed) opens a new thread at the user's
 * interface, so whatever the musing turn sends reaches them there and their reply continues it. With a threadId it passes.
 */
export function driveRoute(origin: () => InterfaceRef | undefined, idleThread?: () => string | undefined): Rule {
  return {
    name: "drive-route",
    evaluate(event) {
      if (event.source !== DRIVE_SOURCE || event.threadId !== undefined) return "pass";
      // drive.idle goes back to the one idle thread while it is open: a new thread per idle turn paid a fresh prompt cache
      // and re-judged the same agenda from nothing every time (agenda 69e5e41c).
      if (event.type === DRIVE_IDLE) {
        const reuse = idleThread?.();
        if (reuse !== undefined) return { route: { thread: reuse } };
      }
      const to = origin();
      return to === undefined ? "pass" : { route: { newThread: to } };
    },
  };
}

export class Drive {
  readonly #file: JsonlFile;
  readonly #now: () => number;
  readonly #options: DriveOptions;
  readonly #log: (message: string) => void;
  #config: DriveConfig;
  readonly #agenda = new Map<string, AgendaItem>();
  readonly #initiatives = new Map<string, Initiative>();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #tickCursor: number;
  #prepareCursor: number;
  #started = false;
  #dial = 0;

  constructor(options: DriveOptions) {
    this.#options = options;
    this.#file = new JsonlFile(options.file);
    this.#now = options.now ?? Date.now;
    this.#log = options.log ?? ((message) => console.error(message));
    this.#config = options.config;
    this.#tickCursor = this.#now();
    this.#prepareCursor = this.#tickCursor;
    for (const r of this.#file.read(this.#log) as Partial<Record>[]) {
      if (r.kind === "agenda" && r.item) this.#agenda.set(r.item.id, { ...r.item });
      else if (r.kind === "agenda.fired" && r.id !== undefined) {
        const item = this.#agenda.get(r.id);
        if (item) item.fired = true;
      } else if (r.kind === "agenda.recalled" && r.id !== undefined && typeof r.at === "number") {
        const item = this.#agenda.get(r.id);
        if (item) item.recalledAt = r.at;
      } else if (r.kind === "agenda.closed" && r.id !== undefined) {
        const item = this.#agenda.get(r.id);
        if (item && (r.status === "done" || r.status === "dropped")) {
          item.status = r.status;
          if (r.note !== undefined) item.note = r.note;
        }
      } else if (r.kind === "agenda.assessed" && r.id !== undefined && (VERDICTS as readonly string[]).includes(r.verdict as string)) {
        const item = this.#agenda.get(r.id);
        if (item) this.#applyAssessment(item, r.verdict as Verdict, r.note, r.evidence, r.at ?? 0, r.scores);
      } else if (r.kind === "dial" && typeof r.level === "number" && (DIAL_LEVELS as readonly number[]).includes(r.level)) this.#dial = r.level;
      else if (r.kind === "boundary" && typeof r.at === "number") {
        this.#lastBoundary = r.at;
        for (const [id, sig] of Object.entries(r.offered ?? {})) this.#boundaryOffered.set(id, sig);
      } else if (r.kind === "initiative" && r.initiative) this.#initiatives.set(r.initiative.id, { ...r.initiative });
      else if (r.kind === "outcome" && r.id !== undefined && r.outcome !== undefined) {
        const i = this.#initiatives.get(r.id);
        if (i) {
          i.outcome = r.outcome;
          if (r.at !== undefined) i.outcomeAt = r.at;
        }
      }
    }
  }

  get config(): DriveConfig {
    return this.#config;
  }

  configure(config: DriveConfig): void {
    this.#config = config;
    this.#arm();
  }

  /** The user's word on how often rhobot speaks first: scales the daily cap and the cost of an interruption. Kept across restarts. */
  setDial(level: number, note?: string): { level: number; dailyCap: number } {
    if (!(DIAL_LEVELS as readonly number[]).includes(level)) throw new Error(`level must be one of ${DIAL_LEVELS.join(", ")}`);
    this.#dial = level;
    this.#file.append({ kind: "dial", level, ...(note === undefined ? {} : { note }), at: this.#now() } satisfies Record);
    return { level, dailyCap: this.dailyCap() };
  }

  /** The configured cap scaled by the dial (level -2: 0, only urgent passes). */
  dailyCap(): number {
    return Math.round(this.#config.dailyCap * (DIAL_CAP[String(this.#dial)] ?? 1));
  }

  // ---- agenda

  agendaAdd(threadId: string, spec: { drive: string; what: string; why: string; due?: string; expires?: string; condition?: string; notifyIf?: string; occurrence?: string; evidence?: string[]; urgency?: number; impact?: number; effort?: number; implementable?: boolean }): { id: string; due?: string; expires?: string; hint?: string } {
    for (const k of ["urgency", "impact", "effort"] as const) {
      const v = spec[k];
      if (v !== undefined && !(v >= 0 && v <= 1)) throw new Error(`${k} must be between 0 and 1`);
    }
    if (spec.occurrence !== undefined && spec.occurrence !== "once" && spec.occurrence !== "recurring") throw new Error("occurrence must be once or recurring");
    if (!(DRIVES as readonly string[]).includes(spec.drive)) throw new Error(`drive must be one of ${DRIVES.join(", ")}`);
    if (spec.what.trim() === "" || spec.why.trim() === "") throw new Error("what and why must not be empty");
    const now = this.#now();
    const due = spec.due === undefined ? undefined : parseWhen(spec.due, now);
    const expires = spec.expires === undefined ? undefined : parseWhen(spec.expires, now);
    if (due !== undefined && due <= now) throw new Error(`due: ${spec.due} is already past`);
    if (expires !== undefined && expires <= now) throw new Error(`expires: ${spec.expires} is already past`);
    const item: AgendaItem = { id: randomUUID().slice(0, 8), threadId, drive: spec.drive as DriveKind, what: spec.what, why: spec.why, createdAt: now, status: "open", ...(due === undefined ? {} : { due }), ...(expires === undefined ? {} : { expires }), ...(spec.condition === undefined || spec.condition.trim() === "" ? {} : { condition: spec.condition }), ...(spec.notifyIf === undefined || spec.notifyIf.trim() === "" ? {} : { notifyIf: spec.notifyIf }), ...(spec.occurrence === undefined ? {} : { occurrence: spec.occurrence }), ...(spec.evidence === undefined || spec.evidence.length === 0 ? {} : { evidence: [...spec.evidence] }), ...(spec.urgency === undefined ? {} : { urgency: spec.urgency }), ...(spec.impact === undefined ? {} : { impact: spec.impact }), ...(spec.effort === undefined ? {} : { effort: spec.effort }), ...(spec.implementable === true ? { implementable: true } : {}) };
    this.#file.append({ kind: "agenda", item } satisfies Record);
    this.#agenda.set(item.id, item);
    this.#arm();
    // The user's correction: a rhobot change that waits on nothing is built now, not parked.
    const hint = spec.implementable === true && spec.condition === undefined && spec.due === undefined ? "implementable with no outside condition: build it this turn (self_check, self_deploy) unless something else is in flight; otherwise the next drive.tick builds it" : undefined;
    return { id: item.id, ...(due === undefined ? {} : { due: kst(due) }), ...(expires === undefined ? {} : { expires: kst(expires) }), ...(hint === undefined ? {} : { hint }) };
  }

  agendaClose(id: string, status: "done" | "dropped", note?: string): boolean {
    const item = this.#agenda.get(id);
    if (!item || item.status !== "open") return false;
    this.#file.append({ kind: "agenda.closed", id, status, ...(note === undefined ? {} : { note }), at: this.#now() } satisfies Record);
    item.status = status;
    if (note !== undefined) item.note = note;
    this.#arm();
    return true;
  }

  /**
   * Judge an open item against a new observation (Pro-Memory): act (it is due now), observe (a specific fact is missing),
   * wait (not yet; relevance is not readiness), satisfied (already fulfilled), invalidated (withdrawn). A once item that is
   * acted on, and any satisfied or invalidated item, closes; a recurring item stays open after act or satisfied. New evidence is appended.
   */
  agendaAssess(id: string, verdict: Verdict, note?: string, evidence?: string[], scores?: AgendaScores): { closed: boolean; status: AgendaItem["status"]; deferrals: number; priority: number } | undefined {
    const item = this.#agenda.get(id);
    if (!item || item.status !== "open") return undefined;
    if (!(VERDICTS as readonly string[]).includes(verdict)) throw new Error(`verdict must be one of ${VERDICTS.join(", ")}`);
    for (const k of ["urgency", "impact", "effort"] as const) {
      const v = scores?.[k];
      if (v !== undefined && !(v >= 0 && v <= 1)) throw new Error(`${k} must be between 0 and 1`);
    }
    const clean = scores === undefined ? undefined : Object.fromEntries(Object.entries(scores).filter(([, v]) => v !== undefined)) as AgendaScores;
    const hasScores = clean !== undefined && Object.keys(clean).length > 0;
    const at = this.#now();
    this.#file.append({ kind: "agenda.assessed", id, verdict, ...(note === undefined ? {} : { note }), ...(evidence === undefined || evidence.length === 0 ? {} : { evidence }), at, ...(hasScores ? { scores: clean } : {}) } satisfies Record);
    this.#applyAssessment(item, verdict, note, evidence, at, hasScores ? clean : undefined);
    this.#arm();
    return { closed: item.status !== "open", status: item.status, deferrals: item.deferrals ?? 0, priority: agendaPriority(item) };
  }

  #applyAssessment(item: AgendaItem, verdict: Verdict, note: string | undefined, evidence: string[] | undefined, at: number, scores?: AgendaScores): void {
    if (scores !== undefined) Object.assign(item, scores);
    item.lastVerdict = { verdict, ...(note === undefined ? {} : { note }), at };
    if (verdict === "wait") item.deferrals = (item.deferrals ?? 0) + 1;
    if (evidence !== undefined && evidence.length > 0) item.evidence = [...new Set([...(item.evidence ?? []), ...evidence])];
    const recurring = item.occurrence === "recurring";
    if (verdict === "invalidated") item.status = "dropped";
    else if ((verdict === "act" || verdict === "satisfied") && !recurring) item.status = "done";
    if (item.status !== "open" && note !== undefined) item.note = note;
  }

  /** Open items (of one thread, or all), soonest due first. */
  agendaOpen(threadId?: string): AgendaItem[] {
    return [...this.#agenda.values()]
      .filter((i) => i.status === "open" && (threadId === undefined || i.threadId === threadId))
      .sort((a, b) => (a.due ?? Infinity) - (b.due ?? Infinity) || a.createdAt - b.createdAt);
  }

  /**
   * Sudden recall: the one faded item (of any thread) the user's words bring back, or undefined, which is the usual case.
   * A word counts when few open items hold it, so everyday words cue nothing. Matching is by words alone: a link that shares
   * none (an anniversary and a restaurant) is left to the tick's random draw.
   */
  comesToMind(text: string): { id: string; what: string; condition?: string; ageDays: number } | undefined {
    const now = this.#now();
    const open = this.agendaOpen().map((item) => ({ item, own: cueWords(`${item.what} ${item.condition ?? ""}`) }));
    const rare = Math.max(3, Math.floor(open.length * 0.03));
    const scores = new Map<AgendaItem, { score: number; words: string[]; hit: Set<string> }>();
    for (const word of cueWords(text.replace(PASTED, " ").slice(0, RECALL_TEXT_MAX))) {
      const holders = open.filter(({ own }) => own.some((w) => sameWord(w, word)));
      if (holders.length > rare) continue;
      for (const { item, own } of holders) {
        const s = scores.get(item) ?? { score: 0, words: [], hit: new Set<string>() };
        // One word of the item counts once, however many endings the user gave it (조건이, 조건을).
        const mine = own.find((w) => sameWord(w, word)) as string;
        if (s.hit.has(mine)) continue;
        s.hit.add(mine);
        s.score += Math.log((open.length + 1) / holders.length);
        s.words.push(word);
        scores.set(item, s);
      }
    }
    const best = [...scores]
      .filter(([i, s]) => s.words.length >= RECALL_WORDS && now - Math.max(touchedAt(i), i.lastVerdict?.at ?? 0) >= RECALL_IDLE_MS && now - (i.recalledAt ?? 0) >= RECALL_GAP_MS)
      .sort((a, b) => b[1].score - a[1].score)[0];
    if (best === undefined) return undefined;
    const [item, { words: cue }] = best;
    this.#file.append({ kind: "agenda.recalled", id: item.id, words: cue, at: now } satisfies Record);
    item.recalledAt = now;
    this.#log(`agenda ${item.id} came to mind: ${cue.join(", ")}`);
    return { id: item.id, what: clip(item.what), ...(item.condition === undefined ? {} : { condition: clip(item.condition) }), ageDays: Math.floor((now - item.createdAt) / 86_400_000) };
  }

  // ---- ledger

  log(threadId: string, spec: { category: string; mode: Mode; what: string; why: string; situation?: string }): { id: string } {
    if (spec.category.trim() === "") throw new Error("category must not be empty");
    const situation = spec.situation?.trim();
    const initiative: Initiative = { id: randomUUID().slice(0, 8), threadId, category: spec.category.trim(), mode: spec.mode, what: spec.what, why: spec.why, at: this.#now(), ...(situation === undefined || situation === "" ? {} : { situation }) };
    this.#file.append({ kind: "initiative", initiative } satisfies Record);
    this.#initiatives.set(initiative.id, initiative);
    return { id: initiative.id };
  }

  /** missed: a need the user had to raise themselves that rhobot could have met; give the category, no id. */
  feedback(spec: { id?: string; outcome: Outcome; category?: string; threadId: string; what?: string; situation?: string }): { id: string; trust: number } {
    const now = this.#now();
    let id = spec.id;
    if (spec.outcome === "missed" && id === undefined) {
      if (spec.category === undefined) throw new Error("missed needs a category");
      id = this.log(spec.threadId, { category: spec.category, mode: "silent", what: spec.what ?? "(missed need)", why: "the user raised it first", ...(spec.situation === undefined ? {} : { situation: spec.situation }) }).id;
    }
    const initiative = id === undefined ? undefined : this.#initiatives.get(id);
    if (!initiative || id === undefined) throw new Error(`no initiative ${spec.id ?? ""}`);
    this.#file.append({ kind: "outcome", id, outcome: spec.outcome, at: now } satisfies Record);
    initiative.outcome = spec.outcome;
    initiative.outcomeAt = now;
    return { id, trust: this.trust(initiative.category) };
  }

  #outcomeOf(i: Initiative, now: number): Outcome | undefined {
    if (i.outcome !== undefined) return i.outcome;
    return visible(i.mode) && now - i.at >= IGNORED_AFTER_MS ? "ignored" : undefined;
  }

  trust(category: string): number {
    const now = this.#now();
    let trust = TRUST_START;
    for (const i of [...this.#initiatives.values()].filter((x) => x.category === category).sort((a, b) => a.at - b.at)) {
      const outcome = this.#outcomeOf(i, now);
      if (outcome !== undefined) trust = clamp(trust + TRUST_STEP[outcome]);
    }
    return Math.round(trust * 100) / 100;
  }

  mutedUntil(category: string): number | undefined {
    const stops = [...this.#initiatives.values()].filter((i) => i.category === category && i.outcome === "stop").map((i) => (i.outcomeAt ?? i.at) + MUTE_MS);
    const until = stops.length === 0 ? undefined : Math.max(...stops);
    return until !== undefined && until > this.#now() ? until : undefined;
  }

  /** Unsolicited interventions that reached the user (not silent, not prepare) logged today, Asia/Seoul. */
  usedToday(): number {
    const today = dayKst(this.#now());
    return [...this.#initiatives.values()].filter((i) => visible(i.mode) && dayKst(i.at) === today).length;
  }

  /** Visible initiatives with no recorded outcome, logged between minAgeMs and IGNORED_AFTER_MS ago (the feedback classifier's queue). */
  unanswered(minAgeMs: number): Initiative[] {
    const now = this.#now();
    return [...this.#initiatives.values()].filter((i) => visible(i.mode) && i.outcome === undefined && now - i.at >= minAgeMs && now - i.at < IGNORED_AFTER_MS);
  }

  /**
   * Past initiatives with an outcome whose situation (what, when none was given) resembles this one, most similar first; the
   * same category breaks ties. A long what must not water down a matching situation, so the two are not compared together. Contrastive evidence in the spirit of Coco's prompt evolution: what landed and what did not in a similar moment.
   */
  precedents(situation: string, category?: string, limit = 5): Precedent[] {
    const now = this.#now();
    const query = pieces(situation);
    const found: (Precedent & { score: number })[] = [];
    for (const i of this.#initiatives.values()) {
      const outcome = this.#outcomeOf(i, now);
      if (outcome === undefined) continue;
      const similarity = jaccard(query, pieces(i.situation ?? i.what));
      if (similarity < PRECEDENT_MIN) continue;
      found.push({ id: i.id, category: i.category, mode: i.mode, what: i.what, ...(i.situation === undefined ? {} : { situation: i.situation }), outcome, at: kst(i.at), similarity: Math.round(similarity * 100) / 100, score: similarity + (i.category === category ? 0.05 : 0) });
    }
    return found.sort((a, b) => b.score - a.score).slice(0, limit).map(({ score: _, ...p }) => p);
  }

  // ---- gate

  gate(input: GateInput): GateVerdict {
    const now = this.#now();
    const p = clamp(input.pNeed);
    const value = clamp(input.value);
    const categoryTrust = this.trust(input.category);
    let trust = categoryTrust;
    const used = this.usedToday();
    const reasons: string[] = [];
    const situation = input.situation?.trim();
    const precedents = situation === undefined || situation === "" ? [] : this.precedents(situation, input.category);
    if (precedents.length >= SITUATED_MIN) {
      // Situated trust: replay the precedents' outcomes, oldest first, and meet the category's trust halfway.
      let situated = TRUST_START;
      for (const pr of [...precedents].sort((a, b) => a.at.localeCompare(b.at))) situated = clamp(situated + TRUST_STEP[pr.outcome]);
      trust = Math.round(((categoryTrust + situated) / 2) * 100) / 100;
      reasons.push(`situated trust ${trust} (category ${categoryTrust}, ${precedents.length} similar past moments ${Math.round(situated * 100) / 100})`);
    }
    const withPrecedents = (v: GateVerdict): GateVerdict => (precedents.length === 0 ? v : { ...v, precedents });
    const muted = this.mutedUntil(input.category);
    if (muted !== undefined) return withPrecedents({ mode: "silent", advantage: 0, trust, reasons: [`category "${input.category}" muted by the user until ${kst(muted)}`] });
    return withPrecedents(this.#decide(input, p, value, trust, used, reasons, now));
  }

  #decide(input: GateInput, p: number, value: number, trust: number, used: number, reasons: string[], now: number): GateVerdict {
    const worth = p * value;
    const held = (why: string): GateVerdict =>
      worth >= PREPARE_MIN
        ? { mode: "prepare", advantage: 0, trust, reasons: [...reasons, why,"worth preparing: do the reversible groundwork now (look it up, draft it, keep it in memory) and leave an agenda item to show it when the user is around; send nothing"] }
        : { mode: "silent", advantage: 0, trust, reasons: [...reasons, why, "keep it on the agenda"] };
    if (!input.urgent && inQuietHours(this.#config.quietHours, now)) return held("quiet hours: nothing reaches the user unless it is urgent");
    const cap = this.dailyCap();
    if (!input.urgent && used >= cap) return held(`daily cap reached (${used}/${cap}${this.#dial === 0 ? "" : `, the user's dial at ${this.#dial}`}): hold it for tomorrow or the next digest`);
    // Interruption grows with what was already sent today; low trust makes an interruption cost more; the dial moves it.
    const interruption = Math.max(0, 0.1 + 0.05 * used + 0.1 * (1 - trust) - 0.05 * this.#dial);
    const risk = input.reversible ? 0 : 0.3 * (1 - p);
    const waiting = input.urgent ? 0 : 0.15;
    const advantage = Math.round((p * value - interruption - risk - waiting) * 100) / 100;
    reasons.push(`need ${p}×value ${value} − interruption ${interruption.toFixed(2)} − risk ${risk.toFixed(2)} − waiting ${waiting.toFixed(2)}`);
    if (advantage <= 0) {
      // Not worth an interruption now, but a likely, valuable need is still worth the groundwork (sleep-time compute).
      if (p >= 0.5 && worth >= PREPARE_MIN) {
        reasons.push("not worth interrupting now, but worth preparing: do the reversible groundwork quietly and show it at the next tick or when the user asks; send nothing now");
        return { mode: "prepare", advantage, trust, reasons };
      }
      reasons.push("staying silent is worth more now; keep it on the agenda");
      return { mode: "silent", advantage, trust, reasons };
    }
    if (p < 0.5) {
      reasons.push("the need itself is uncertain: ask before doing the work");
      return { mode: "ask", advantage, trust, reasons };
    }
    if (input.reversible && trust >= EXECUTE_TRUST) {
      reasons.push(`trust ${trust} ≥ ${EXECUTE_TRUST} and reversible: do it, then report with an undo path`);
      return { mode: "execute", advantage, trust, reasons };
    }
    reasons.push(input.reversible ? `trust ${trust} < ${EXECUTE_TRUST}: suggest, do not act` : "not reversible: suggest, never act on your own");
    return { mode: "suggest", advantage, trust, reasons };
  }

  // ---- status, tick

  status() {
    const now = this.#now();
    const categories = [...new Set([...this.#initiatives.values()].map((i) => i.category))].sort();
    const recent = [...this.#initiatives.values()].sort((a, b) => b.at - a.at).slice(0, 10);
    const open = this.agendaOpen().sort((a, b) => agendaPriority(b) - agendaPriority(a));
    // Buildable now: one with a condition or due time, or last judged to wait, only comes up when that is judged met (the agenda rows
    // below, the triage). Listed here, the same few waiting items were read again on every idle wake and hid the rest.
    const implementable = open.filter((i) => i.implementable === true && i.condition === undefined && i.due === undefined && i.lastVerdict?.verdict !== "wait");
    // The list rides on every tick, so it is capped: whole, it grew with the agenda until reading it left the turn no room to
    // look at the user's day. Prepared work and items due within a day always show; the user's items come before rhobot's own.
    const must = (i: AgendaItem) => i.evidence?.some((e) => e.includes("prepared/")) === true || (i.due !== undefined && i.due - now < 86_400_000);
    const rank = (i: AgendaItem) => (must(i) ? 0 : i.drive === "competence" ? 2 : 1);
    const shown = [...open].sort((a, b) => rank(a) - rank(b) || vividness(b, now) - vividness(a, now)).slice(0, DIGEST_AGENDA_MAX);
    const left = open.length - shown.length;
    return {
      now: kst(now),
      quietHours: inQuietHours(this.#config.quietHours, now),
      usedToday: this.usedToday(),
      dailyCap: this.dailyCap(),
      dial: this.#dial,
      // Highest priority first (urgent and important, then cheap); the tick builds the top implementable one.
      implementable: implementable.slice(0, DIGEST_IMPLEMENTABLE_MAX).map((i) => ({ id: i.id, what: clip(i.what), priority: agendaPriority(i) })),
      agenda: shown.map((i) => ({ id: i.id, threadId: i.threadId, drive: i.drive, what: clip(i.what), why: clip(i.why), ageHours: Math.round((now - i.createdAt) / 3_600_000), priority: agendaPriority(i), ...(implementable.includes(i) ? { implementable: true } : {}), ...(i.deferrals === undefined ? {} : { deferrals: i.deferrals }), ...(i.condition === undefined ? {} : { condition: clip(i.condition) }), ...(i.notifyIf === undefined ? {} : { notifyIf: clip(i.notifyIf) }), ...(i.occurrence === undefined ? {} : { occurrence: i.occurrence }), ...(must(i) && i.evidence !== undefined ? { evidence: i.evidence.filter((e) => e.includes("prepared/")) } : {}), ...(i.lastVerdict === undefined ? {} : { lastVerdict: `${i.lastVerdict.verdict} @${kst(i.lastVerdict.at)}` }), ...(i.due === undefined ? {} : { due: kst(i.due) }), ...(i.expires === undefined ? {} : { expires: kst(i.expires) }) })),
      // Nothing is dropped silently: what was left out, and how to reach it.
      ...(left === 0 ? {} : { agendaLeftOut: `${left} more open items (${open.length} in all, ${implementable.length} implementable). Texts here are clipped: agenda_list with id gives one in full, with all_threads and query finds the rest by topic` }),
      trust: Object.fromEntries(categories.map((c) => [c, this.trust(c)])),
      muted: Object.fromEntries(categories.flatMap((c) => { const m = this.mutedUntil(c); return m === undefined ? [] : [[c, kst(m)]]; })),
      recent: recent.map((i) => ({ id: i.id, category: i.category, mode: i.mode, what: i.what, at: kst(i.at), outcome: this.#outcomeOf(i, now) ?? "pending" })),
      // What already reached the user lately (the reported.md pattern): a tick checks this before raising the same thing again.
      reported: this.reported(now),
    };
  }

  /**
   * One open agenda item drawn at random for the tick to triage (DEFER | WORK_NOW | DROP). The digest is sorted by priority,
   * so low-priority items were never looked at again and sat open for days; a random draw gives every item a turn. Items
   * judged in the last day are drawn only when nothing else is open. Kept out of status() so digestKey stays stable.
   */
  triagePick(random: () => number = Math.random): { id: string; what: string; why: string; ageHours: number; deferrals?: number; lastVerdict?: string } | undefined {
    const now = this.#now();
    const open = this.agendaOpen();
    const fresh = open.filter((i) => i.lastVerdict === undefined || now - i.lastVerdict.at > 86_400_000);
    const pool = fresh.length > 0 ? fresh : open;
    const item = pool[Math.floor(random() * pool.length)];
    if (item === undefined) return undefined;
    return { id: item.id, what: item.what, why: item.why, ageHours: Math.round((now - item.createdAt) / 3_600_000), ...(item.deferrals === undefined ? {} : { deferrals: item.deferrals }), ...(item.lastVerdict === undefined ? {} : { lastVerdict: `${item.lastVerdict.verdict} @${kst(item.lastVerdict.at)}` }) };
  }

  /** Initiatives that reached the user (ask, suggest, execute) in the last REPORTED_DAYS days, newest first, one line each. */
  reported(now = this.#now()): string[] {
    const since = now - REPORTED_DAYS * 86_400_000;
    return [...this.#initiatives.values()]
      .filter((i) => i.at >= since && (i.mode === "ask" || i.mode === "suggest" || i.mode === "execute"))
      .sort((a, b) => b.at - a.at)
      .slice(0, REPORTED_MAX)
      .map((i) => `${kst(i.at).slice(0, 16)} [${i.category}/${i.mode}, ${this.#outcomeOf(i, now) ?? "pending"}] ${i.what.length > 120 ? `${i.what.slice(0, 119)}…` : i.what}`);
  }

  /** Raises what fell due: agenda items (once each), expiries (dropped), and the musing tick. */
  tick(): void {
    const now = this.#now();
    for (const item of [...this.#agenda.values()]) {
      if (item.status !== "open") continue;
      if (item.expires !== undefined && item.expires <= now) {
        this.agendaClose(item.id, "dropped", "expired");
        continue;
      }
      if (item.due !== undefined && item.due <= now && !item.fired) {
        try {
          this.#options.due(item);
        } catch (error) {
          this.#log(`agenda ${item.id} due failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        this.#file.append({ kind: "agenda.fired", id: item.id, at: now } satisfies Record);
        item.fired = true;
      }
    }
    const tickDue = this.#tickDue();
    if (tickDue !== undefined && tickDue <= now) {
      // A tick missed while down is not caught up: musing about a stale moment is worth nothing.
      const stale = now - tickDue > 30 * 60_000;
      this.#tickCursor = now;
      if (!stale && !inQuietHours(this.#config.quietHours, now) && (this.#options.mayTick?.() ?? true)) {
        try {
          this.#options.tick?.(this.status());
        } catch (error) {
          this.#log(`drive tick failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    const prepareDue = this.#prepareDue();
    if (prepareDue !== undefined && prepareDue <= now) {
      // Quiet hours are its point; staleness and the quota still hold it back.
      const stale = now - prepareDue > 30 * 60_000;
      this.#prepareCursor = now;
      if (!stale && (this.#options.mayTick?.() ?? true)) {
        try {
          this.#options.prepare?.(this.status());
        } catch (error) {
          this.#log(`drive prepare failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    this.#arm();
  }

  #tickDue(): number | undefined {
    if (!this.#config.enabled || this.#options.tick === undefined) return undefined;
    try {
      return nextCron(this.#config.tickCron, this.#tickCursor);
    } catch {
      return undefined;
    }
  }

  #prepareDue(): number | undefined {
    if (!this.#config.enabled || this.#options.prepare === undefined || this.#config.prepareCron === "") return undefined;
    try {
      return nextCron(this.#config.prepareCron, this.#prepareCursor);
    } catch {
      return undefined;
    }
  }

  #boundaryTimer: ReturnType<typeof setTimeout> | undefined;
  #lastBoundary = 0;
  /** Item id → its signature when a boundary last offered it (see #boundarySig). */
  readonly #boundaryOffered = new Map<string, number>();

  /** A user message: the conversation goes on, so the boundary moves to BOUNDARY_IDLE_MS after it (the conversation went quiet). */
  userActive(): void {
    this.#idleStreak = 0;
    this.#armBoundary("conversation-idle", BOUNDARY_IDLE_MS);
  }

  /** A deploy finished: a boundary shortly after, unless the user writes again first (then the idle one replaces it). */
  deployDone(): void {
    this.#idleStreak = 0;
    this.#armBoundary("deploy-done", BOUNDARY_DEPLOY_MS);
  }

  #armBoundary(kind: string, delayMs: number): void {
    if (!this.#started) return;
    clearTimeout(this.#boundaryTimer);
    this.#boundaryTimer = setTimeout(() => this.boundary(kind), delayMs);
    this.#boundaryTimer.unref?.();
  }

  /** What makes a prepared item worth offering again: new evidence (more prepared work) since it was offered. */
  static #boundarySig(item: AgendaItem): number {
    return item.evidence?.length ?? 0;
  }

  /** Prepared work still open: agenda items whose evidence or text names a prepared/ note. */
  prepared(): AgendaItem[] {
    return this.agendaOpen().filter((i) => i.evidence?.some((e) => e.includes("prepared/")) === true || i.what.includes("prepared/"));
  }

  /**
   * Raises drive.boundary when prepared work waits, outside quiet hours, the quota allowing, at most once per BOUNDARY_GAP_MS.
   * Returns whether it was raised.
   */
  boundary(kind: string): boolean {
    const now = this.#now();
    if (!this.#config.enabled || this.#options.boundary === undefined) return false;
    if (now - this.#lastBoundary < BOUNDARY_GAP_MS || inQuietHours(this.#config.quietHours, now)) return false;
    if (!(this.#options.mayTick?.() ?? true)) return false;
    // Only items new or with new evidence since a boundary last offered them: every deploy restarts rhobot and raised a
    // deploy-done boundary with the same already-judged items, so a fresh thread opened, found nothing new and exited at once
    // (three times in 30 minutes on 2026-12-08).
    const prepared = this.prepared().filter((i) => this.#boundaryOffered.get(i.id) !== Drive.#boundarySig(i));
    if (prepared.length === 0) return false;
    this.#lastBoundary = now;
    const offered: { [id: string]: number } = {};
    for (const i of prepared) {
      offered[i.id] = Drive.#boundarySig(i);
      this.#boundaryOffered.set(i.id, offered[i.id]!);
    }
    this.#file.append({ kind: "boundary", at: now, offered } satisfies Record);
    try {
      this.#options.boundary({ kind, prepared: prepared.map((i) => ({ id: i.id, what: i.what, ...(i.evidence === undefined ? {} : { evidence: i.evidence }) })) });
    } catch (error) {
      this.#log(`drive boundary failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return true;
  }

  #idleTimer: ReturnType<typeof setInterval> | undefined;
  #lastBusy = 0;
  /** Idles raised back to back in the current stretch (quiet or day); each doubles the wait before the next. */
  #idleStreak = 0;
  #idleQuiet: boolean | undefined;

  /**
   * One check of the idle loop: a busy system pushes the idle moment back; IDLE_AFTER_MS of nothing running, mayIdle allowing,
   * raises drive.idle. Raising counts as activity, so the next one waits for that turn to end and the system to rest again.
   * The wait doubles with each idle raised back to back (up to IDLE_QUIET_MAX_MS at night, IDLE_DAY_MAX_MS by day); a user
   * message, a finished deploy or the switch into or out of quiet hours resets it. Returns whether it was raised.
   */
  idleCheck(): boolean {
    const now = this.#now();
    if (this.#lastBusy === 0) this.#lastBusy = now;
    const quiet = inQuietHours(this.#config.quietHours, now);
    if (quiet !== this.#idleQuiet) this.#idleStreak = 0; // quiet hours began or ended: a fresh stretch
    this.#idleQuiet = quiet;
    if (this.#options.busy?.() === true) {
      this.#lastBusy = now;
      return false;
    }
    const wait = Math.min(IDLE_AFTER_MS * 2 ** this.#idleStreak, quiet ? IDLE_QUIET_MAX_MS : IDLE_DAY_MAX_MS);
    if (!this.#config.enabled || this.#options.idle === undefined || now - this.#lastBusy < wait) return false;
    if (!(this.#options.mayIdle?.() ?? false)) return false;
    this.#lastBusy = now;
    this.#idleStreak++;
    try {
      this.#options.idle({ digest: this.status(), quiet });
    } catch (error) {
      this.#log(`drive idle failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return true;
  }

  start(): void {
    this.#started = true;
    this.tick();
    if (this.#options.idle !== undefined) {
      this.#idleTimer = setInterval(() => this.idleCheck(), IDLE_CHECK_MS);
      this.#idleTimer.unref?.();
    }
  }

  stop(): void {
    this.#started = false;
    clearInterval(this.#idleTimer);
    clearTimeout(this.#boundaryTimer);
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#file.close();
  }

  #arm(): void {
    if (!this.#started) return;
    clearTimeout(this.#timer);
    const dues: number[] = [];
    for (const i of this.#agenda.values()) {
      if (i.status !== "open") continue;
      if (i.due !== undefined && !i.fired) dues.push(i.due);
      if (i.expires !== undefined) dues.push(i.expires);
    }
    const tick = this.#tickDue();
    if (tick !== undefined) dues.push(tick);
    const prepare = this.#prepareDue();
    if (prepare !== undefined) dues.push(prepare);
    if (dues.length === 0) return;
    const delay = Math.min(Math.max(Math.min(...dues) - this.#now(), 0), 2 ** 31 - 1);
    this.#timer = setTimeout(() => this.tick(), delay);
    this.#timer.unref();
  }
}
