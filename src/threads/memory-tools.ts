// The tools of what rhobot remembers: recall (memory, conversations, threads, the log) and the writes to the shared memory.
import { z } from "zod";
import type { OkfMemory } from "../memory/okf.ts";
import { MEMORY_BASES, SKILL_MAX, skillTooBig } from "../memory/okf-form.ts";
import { coverage as memoryCoverage, evaluate as evaluateMemoryRanking } from "../memory/rank-eval.ts";
import type { RuleCritic } from "../memory/rule-critic.ts";
import { supersede, type SupersedeJudge } from "../memory/supersede.ts";
import { untrustedInputs } from "../supervisor/tier.ts";
import { formatWhen, parseWhen, WHEN_FORMAT } from "../todo/when.ts";
import type { AgentTools } from "./agent-thread.ts";
import { isPersonalPath, shareWithWork } from "./guest.ts";
import { critiqueSharedPromptWrites, gateMemoryWrites, guardSharedPromptWrites, ruleEditOf, SKILL_WRITES, USER_CONVERSATION_TYPES } from "./shared-writes.ts";
import { def, STR, type NeutralTool } from "./tool-def.ts";
import type { ToolDeps, ToolRun } from "./tools.ts";

/** What a run is offered of the memory: the tools of the shared notes, and recall. In two parts, as others stand between them in the catalog. */
export function memoryCatalog({ tools, deps, threadId }: ToolRun): { shared: NeutralTool[]; recall: NeutralTool[] } {
  const { memory, transcript, review } = deps;
  const seen = memory ? SeenNotes.of(memory, threadId) : undefined;
  const incoming = (): string[] => (threadId === undefined || transcript?.incomingTypes === undefined ? [] : [...transcript.incomingTypes(threadId)]);
  return {
    shared: memory ? memoryTools(memory, threadId, () => untrustedInputs(incoming()), (question, options) => tools.requestDecision(question, options).id, deps.ruleCritic, () => incoming().some((t) => USER_CONVERSATION_TYPES.has(t)), deps.supersede, seen) : [],
    recall: transcript || memory || review?.logs ? [recallTool(transcript, threadId, tools, memory, review?.logs, seen)] : [],
  };
}

/** The conversation archive: what compaction and handoffs dropped stays findable here. */
function recallTool(transcript: ToolDeps["transcript"], threadId: string | undefined, tools: AgentTools, memory: OkfMemory | undefined, logs: NonNullable<NonNullable<ToolDeps["review"]>["logs"]> | undefined, seen?: SeenNotes): NeutralTool {
  return def(
    "recall",
    "Look things up in what rhobot remembers. source (default conversation): threads = list every thread the host knows (id, origin, agent, auto, lastActivity; find a thread to address or judge); log = the last lines of rhobot's own process log (query: words that must all appear in a line, e.g. \"error\" or a thread id; since, until: ISO times, without them the last day's; limit: lines, default 100, max 500; read it yourself when something failed); memory = the shared memory (OKF bundle): with path (e.g. people/ranolp.md, or the note's uuid) read that concept in full, or, when it is long (tokens), only part of it as whole numbered lines: around: a line number from a hit's lines (radius lines each side, default 5), or query: the lines holding the most of its words (limit, default 10; radius lines beside each, default 0); with a folder path ending in / (e.g. news/2026-12-12/) list every concept under it (path, type, title, description, basis, source, tokens), for a sweep that word search would leave holes in; else search by query (concepts ranked best first: those with all the words, then those with some, rare words and title/description hits weighing more; returns path, type, title, description and source (a long one cut around the match: read the concept for all of it), edited (last write and its age: check an old claim about something that changes against its live source before acting on it) and tokens, the rough cost of reading that concept in full, so open only the hits worth their size; limit). conversation = the following. " +
      "Search the full conversation archive:every message and event this thread (or, with all_threads, any thread) received or sent, kept verbatim outside your context. Use it when a detail from before a compaction or handoff is missing (what the user said, a decision, an id, a link). query: words that must all appear (case-insensitive; empty lists the latest entries). since/until: ISO time bounds, any offset (none: the host's time zone); anything else is an error. Hits come newest first as {at, threadId, direction (in: to the thread, out: from it), type, eventId, text, messageIds?, replyTo?}: messageIds are the chat message ids (Telegram message_id; the user's message, or what a sent one got), replyTo the message it answered; a bare number as query lists the message with that id and its replies first (e.g. to read what payload.replyTo.messageId points at), then texts holding it as a number of its own (not as part of a longer one: give the whole number). around: an eventId from a hit, to read that event whole and the conversation around it (radius entries each side, default 5; long neighbours are cut, radius 0 for the event alone). thread: one other thread's id (from source threads) to read only its conversation, e.g. to judge whether it is over before close_thread.",
    { source: z.enum(["conversation", "threads", "log", "memory"]).optional(), path: STR.optional(), query: STR.optional(), all_threads: z.boolean().optional(), thread: STR.optional(), since: STR.optional(), until: STR.optional(), around: STR.optional(), radius: z.number().int().optional(), limit: z.number().int().optional() },
    (a) => {
      if (a.source === "threads") return tools.listThreads();
      if (a.source === "log") {
        if (!logs) throw new Error("this host has no process log");
        return logs({ lines: Math.min(500, Math.max(1, a.limit ?? 100)), ...(a.query === undefined ? {} : { query: a.query }), ...(a.since === undefined ? {} : { since: a.since }), ...(a.until === undefined ? {} : { until: a.until }) });
      }
      if (a.source === "memory") {
        if (!memory) throw new Error("this host has no shared memory");
        const track = threadId === undefined ? {} : { threadId };
        if (a.path?.endsWith("/")) return memory.list(a.path);
        if (a.path !== undefined && (a.around !== undefined || a.query?.trim())) return memory.readLines(a.path, { ...(a.around === undefined ? {} : { around: Number(a.around) }), ...(a.query === undefined ? {} : { query: a.query }), ...(a.radius === undefined ? {} : { radius: a.radius }), ...(a.limit === undefined ? {} : { limit: a.limit }) }, track);
        if (a.path !== undefined) {
          const text = memory.read(a.path, track);
          seen?.saw(a.path);
          return text;
        }
        if (a.query === undefined) throw new Error("source memory needs path (read) or query (search)");
        return memory.search(a.query, a.limit, track);
      }
      if (!transcript) throw new Error("this host has no conversation archive");
      return transcript.search({
        ...(a.thread !== undefined ? { threadId: a.thread } : a.all_threads === true || threadId === undefined ? {} : { threadId }),
        ...(a.query === undefined ? {} : { query: a.query }),
        ...(a.since === undefined ? {} : { since: a.since }),
        ...(a.until === undefined ? {} : { until: a.until }),
        ...(a.around === undefined ? {} : { around: a.around }),
        ...(a.radius === undefined ? {} : { radius: a.radius }),
        ...(a.limit === undefined ? {} : { limit: a.limit }),
      });
    },
  );
}

/**
 * How to word text that lands in every later prompt (skills, blocks). Patches written from one case drift toward that case:
 * its numbers, source names and message ids in the body, and one more sentence on top each time, so the rules grow long and
 * narrow. The guide sits in the write tools' descriptions so it is read at the moment of writing.
 */
const RULE_TEXT_GUIDE = "Write it as a general rule, short: the mechanism (what goes wrong) and the action, in words that fit every case of that kind. Keep the case out of the body: source names, figures, message or event ids, model names and dates go to memory (a note via memory_write, pointed at by evidence), not the rule. Before adding a sentence, look for one it can replace or merge with, so the text does not only grow; if the new rule is longer than one sentence, it is probably still about the one case. Bad: \"focus gets Vercel's three questions (2026-04): …, as the Feb report caught 6.6→2.0\". Good: \"focus also asks what tests cannot show: behaviour after rollout, blast radius and rollback.\"";

/** A to-do's time as it is stored; throws what is wrong with it. */
function todoWhen(path: string, text: string): string {
  if (!path.startsWith("todo/")) throw new Error("when is for a to-do (a note under todo/)");
  const when = parseWhen(text);
  if (when === undefined) throw new Error(`when: "${text}" is not one of ${WHEN_FORMAT}`);
  return formatWhen(when);
}

/**
 * The version of each note this thread last read or wrote. memory_write replaces a whole file, so writing from a version
 * another thread has since changed would silently drop that thread's lines; such a write is refused. A note this thread
 * never read is not held back (a routine rewrites its own file without reading it). Kept per thread for the life of the
 * process: the catalog is built anew every turn (Claude) or every tool call (Codex), and a note read last turn counts.
 */
class SeenNotes {
  static readonly #threads = new WeakMap<OkfMemory, Map<string, SeenNotes>>();
  static of(memory: OkfMemory, threadId: string | undefined): SeenNotes {
    if (threadId === undefined) return new SeenNotes(memory);
    let threads = SeenNotes.#threads.get(memory);
    if (threads === undefined) SeenNotes.#threads.set(memory, (threads = new Map()));
    let seen = threads.get(threadId);
    if (seen === undefined) threads.set(threadId, (seen = new SeenNotes(memory)));
    return seen;
  }
  readonly #memory: OkfMemory;
  readonly #hashes = new Map<string, string>();
  constructor(memory: OkfMemory) {
    this.#memory = memory;
  }
  saw(ref: string): void {
    const now = this.#memory.version(ref);
    if (now !== undefined) this.#hashes.set(now.id, now.hash);
  }
  /** Whether someone else changed the note after this session saw it. */
  stale(ref: string): boolean {
    const now = this.#memory.version(ref);
    const had = now === undefined ? undefined : this.#hashes.get(now.id);
    return had !== undefined && had !== now!.hash;
  }
  /** Runs this session's own edit of part of a note: it counts as seen after only if it was up to date before. */
  edit<T>(ref: string, run: () => T): T {
    const now = this.#memory.version(ref);
    const current = now !== undefined && this.#hashes.get(now.id) === now.hash;
    try {
      return run();
    } finally {
      if (current) this.saw(ref);
    }
  }
}

/** The shared memory: an OKF bundle every thread reads and writes (src/memory/okf.ts). */
function memoryTools(memory: OkfMemory,threadId: string | undefined, tainted: () => string[] = () => [], ask?: (question: string, options: string[]) => string, critic?: RuleCritic, conversation: () => boolean = () => false, judge?: SupersedeJudge, seen: SeenNotes = new SeenNotes(memory)): NeutralTool[] {
  const thread = threadId === undefined ? {} : { threadId };
  // The writer stays append-only; the memory deletes what the new note supersedes, in the background. Not from a thread
  // that read third-party text: a planted note must not be able to delete good ones.
  const sweep = (path: string) => {
    if (judge === undefined || tainted().length > 0) return;
    void supersede(memory, path, judge)
      .then((gone) => { for (const g of gone) console.log(`memory: deleted ${g.path}, superseded by ${path} (${g.why})`); })
      .catch((error) => console.error(`memory: supersede check of ${path} failed: ${error instanceof Error ? error.message : String(error)}`));
  };
  const guarded = guardSharedPromptWrites([
    def("memory_write", "Write one concept to the shared memory: path (relative, ending in .md), type (required; e.g. person, project, decision, note), optional title, description and tags, and the body in markdown. basis: how the main claim is known (observed: seen in a tool result or file; told: the user said it; inferred: your own guess or summary); source: where (eventId, msg number, URL, sha, file path). Give both whenever you know them; search hits show them so a later reader can weigh or re-check the note. Replaces the file at that path, so read it first when changing a concept; to add or change part of a long note (a wiki) use memory_patch instead of rewriting it. Returns the note's uuid, its lasting name: a path changes when the user rearranges the documents, so name a note by uuid in a schedule or an agenda item (every memory path argument takes a uuid too). when (a to-do under todo/ only): its time, exactly as loosely as the user said it, never with an end or a minute they did not give; the user is told once as it comes near. Forms, Asia/Seoul: " + WHEN_FORMAT + ".", { path: STR, type: STR, title: STR.optional(), description: STR.optional(), tags: z.array(STR).optional(), when: STR.optional(), basis: z.enum(MEMORY_BASES).optional(), source: STR.optional(), body: STR }, ({ path, type, title, description, tags, when, basis, source, body }) => {
      if (seen.stale(path)) throw new Error(`${path} was changed by someone else after this thread read it, and writing it whole would drop their change: read it again and write from that version, or change only your part with memory_patch`);
      const saved = memory.write(path, { type,...(title === undefined ? {} : { title }), ...(description === undefined ? {} : { description }), ...(tags === undefined ? {} : { tags }), ...(when === undefined ? {} : { when: todoWhen(path, when) }),...(basis === undefined ? {} : { basis }), ...(source === undefined ? {} : { source }) }, body);
      seen.saw(saved.path);
      sweep(saved.path);
      return `Saved ${saved.path} (uuid ${saved.uuid}).`;
    }),
    def("memory_patch", "Replace the one exact occurrence of old_text in a memory concept's body with new_text, keeping its front matter (path: relative .md). To insert, give a unique anchor line as old_text and the anchor plus the new lines as new_text. Use it for a long note (a topic wiki) instead of rewriting it whole with memory_write: a rewrite drops what another thread wrote meanwhile. title: a new title for the note (the panel's document tree shows it); alone, only the title changes. when: another time for a to-do (memory_write's forms; \"\" takes it off), alone or with the rest.", { path: STR, old_text: STR.optional(), new_text: STR.optional(), title: STR.optional(), when: STR.optional() }, ({ path, old_text, new_text, title, when }) => {
      const time = when === undefined || when === "" ? undefined : todoWhen(memory.current(path), when);
      // No supersede sweep: a one-line edit is not a new concept that replaces other notes.
      if ((old_text === undefined) !== (new_text === undefined)) throw new Error("give old_text and new_text together");
      if (old_text === undefined && title === undefined && when === undefined) throw new Error("give old_text and new_text, title or when");
      return seen.edit(path, () => {
        const done = old_text === undefined || new_text === undefined ? `Changed ${path}.` : memory.patch(path, old_text, new_text);
        if (title !== undefined) memory.retitle(path, title);
        if (when !== undefined) memory.setFields(path, { when: time });
        return done;
      });
    }),
    def("memory_delete", "Delete one concept from the shared memory: path (relative .md), why (one line). Use it when a note is wrong, superseded or something the user no longer wants done: delete the note that says to do it rather than writing a second note or rule that forbids it (the old note keeps being found and followed). Blocks and skills have their own edit tools. The text is kept in history, so deleting is reversible.", { path: STR, why: STR }, ({ path, why }) => memory.remove(path, why)),
    def("memory_move", "Move concepts of the shared memory to other paths, e.g. to rearrange the document tree of the wiki. moves: {from, to} pairs, both .md files or both folders ending in \"/\". The texts stay as they are and every note naming an old path is pointed at the new one. All or nothing: a missing source or a taken target moves none. Returns moved, relinked (notes rewritten) and stale (blocks and skills still naming an old path: fix them with their own edit tools). Each note keeps its uuid, and its old path still leads to it, so schedules and agenda items need no edit. A moved folder without an index.md gets an empty one.", { moves: z.array(z.object({ from: STR, to: STR })).min(1) }, ({ moves }) => JSON.stringify(memory.move(moves))),
    def("memory_rank_eval","Read-only experiment: replay the logged memory searches (recall source memory) and score alternative rankers (baseline, and length: long concepts marked down by their size today; weights 0.5/1/2) by where the concept the agent then opened would have landed. Returns searches (with hits), unopened (had hits, none opened), empty (no hits at all), trials and per ranker MRR, hit@1, hit@3, and trials moved up (better) or down (worse) against baseline. coverage: partial (best hit holds only some words; an every-word search would have found nothing), partialOpened (of those, a hit was opened), emptyByWords (empty searches by word count) and emptyRecent (the latest 40 such queries).", {}, () => {
      const log = memory.accessLog();
      return { ...evaluateMemoryRanking(log, (path) => memory.size(path)), coverage: memoryCoverage(log) };
    }),
    def("memory_block_append",`Append a line to a memory block (the always-in-prompt memory shown under # Memory blocks in the system prompt, shared by every thread). Fails over the block's char limit. ${RULE_TEXT_GUIDE}`, { label: STR, content: STR }, ({ label, content }) => memory.blockAppend(label, content)),
    def("memory_block_replace", "Replace the one exact occurrence of old_content in a memory block with new_content (empty new_content deletes it). Copy old_content exactly from the system prompt.", { label: STR, old_content: STR, new_content: STR }, ({ label, old_content, new_content }) => memory.blockReplace(label, old_content, new_content)),
    def("memory_block_rethink", "Rewrite a memory block whole (to reorganize or condense it). A label that does not exist yet creates a new block and needs description (what belongs in it); limit is its char limit (default 2000, max 5000).", { label: STR, new_value: STR, description: STR.optional(), limit: z.number().int().positive().optional() }, ({ label, new_value, description, limit }) => memory.blockRethink(label, new_value, { ...(description === undefined ? {} : { description }), ...(limit === undefined ? {} : { limit }) })),
    def("skill_read", "Load one skill (a reusable procedure listed under # Skills in the system prompt) in full: when to use it and its steps. Read it before doing a task it covers.", { name: STR }, ({ name }) => memory.skillRead(name, thread)),
    def("skill_write", `Create or replace a skill: a reusable procedure in the shared memory (skills/<name>.md), listed by name and description in every session's prompt. name: lowercase-with-dashes, named by the task; description: one line saying when to use it; body: the steps, pitfalls and checks in markdown. Write one after a task likely to recur took several steps, trial and error or a correction; for a small fix to an existing skill use skill_patch. ${RULE_TEXT_GUIDE}`, { name: STR, description: STR, body: STR }, ({ name, description, body }) => memory.skillWrite(name, description, body)),
    def("skill_patch", `Replace the one exact occurrence of old_text in a skill's body with new_text (empty new_text deletes it). skill_read it first and copy old_text exactly. evidence: why the edit is right, e.g. the user correction or the failure that showed it (an eventId or one line); an edit with no evidence is flagged by skill_stats. ${RULE_TEXT_GUIDE}`, { name: STR, old_text: STR, new_text: STR, evidence: STR.optional() }, ({ name, old_text, new_text, evidence }) => memory.skillPatch(name, old_text, new_text, evidence)),
    def("skill_stats", "Health of every skill from its usage ledger and text: reads, reads since the last edit, repairs (patched right after being read, so it was wrong in use), edits without evidence, literal ids/dates/paths in the body (overfit sign), size, canary (the last edit judged by repairs per read after it against before it, after 5 reads: pending / validated / regressed / inconclusive-*), and flags (canary-regressed, never-read, stale-60d, often-repaired, patched-without-evidence, overfit-literals, no-checks, long). Use it in skill-review.", {}, () => JSON.stringify(memory.skillStats(), null, 1)),
    def("correction_log", "Record a correction the user made to how rhobot works (tone, length, format, asking instead of doing, a wrong habit), in the turn it happens, next to the block edit. kind: a short stable lowercase-with-dashes name reused for the same kind (check correction_stats first, e.g. message-tone); what: what the user corrected (quote briefly); rule: the general rule it implies; evidence: the eventId or messageId. Returns the kind's history, escalate and advice: escalate true (seen twice without a structural fix, or back after one) means fix it structurally now (config prompt, skill or code, then self_deploy and correction_resolve).", { kind: STR, what: STR, rule: STR, evidence: STR.optional() }, ({ kind, what, rule, evidence }) => memory.correctionLog({ kind, what, rule, ...(evidence === undefined ? {} : { evidence }), ...thread })),
    def("correction_resolve", "Mark a correction kind as structurally fixed: ref is the deploy sha, skill name or config path of the fix. A correction of the same kind after this counts as the fix not holding. note: what this fix changed and, when it replaces a fix that did not hold, why that one missed; the next attempt starts from it.", { kind: STR, ref: STR, note: STR.optional() }, ({ kind, ref, note }) => memory.correctionResolve(kind, ref, note)),
    def("correction_stats", "The correction ledger. open: kinds with corrections since their last fix, in full (corrections, fixes, openSinceFix, recurredAfterFix, the last fix, the latest rules), most open first; settled: the other kinds, one row each with the latest rule. kind: that one kind in full. Read it before correction_log to reuse a kind, and in dreaming / self-review to find corrections still waiting for a structural fix.", { kind: STR.optional() }, ({ kind }) => JSON.stringify(memory.correctionDigest(kind))),
  ], tainted, ask, () => (critic !== undefined && conversation() ? SKILL_WRITES : new Set()), (tool, args) => {
    const s = (k: string) => (typeof args[k] === "string" ? (args[k] as string) : "");
    if (tool === "memory_block_append") memory.blockCheck(() => memory.blockAppend(s("label"), s("content")));
    else if (tool === "memory_block_replace") memory.blockCheck(() => memory.blockReplace(s("label"), s("old_content"), s("new_content")));
    else if (tool === "memory_block_rethink") {
      const limit = typeof args["limit"] === "number" ? args["limit"] : undefined;
      const description = typeof args["description"] === "string" ? args["description"] : undefined;
      memory.blockCheck(() => memory.blockRethink(s("label"), s("new_value"), { ...(description === undefined ? {} : { description }), ...(limit === undefined ? {} : { limit }) }));
    } else if (tool === "skill_patch") memory.skillPatch(s("name"), s("old_text"), s("new_text"), undefined, true);
    else if (tool === "skill_write" && s("body").length > SKILL_MAX) throw new Error(skillTooBig(s("body").length));
  });
  return gateMemoryWrites(critic === undefined ? guarded : critiqueSharedPromptWrites(guarded, critic, (tool, args) => ruleEditOf(memory, tool, args)));
}

const PERSONAL_REFUSAL =
  "personal memory: this chat is the company Slack, so it is not read here. Do not guess its content. If the answer needs it, tell the user in one line that it is personal memory and ask on Telegram (send_to_chat telegram) whether this one note may be used in Slack; once they allow it there, it is shared and this read works.";

/** The path a note is at now, given its uuid or a path it had: whether it is personal goes by that place, not by the name used. */
const placeOf = (memory: Pick<OkfMemory, "current"> | undefined, ref: string): string => {
  try {
    return memory === undefined || ref.endsWith("/") ? ref : memory.current(ref);
  } catch {
    // No such note: the read itself says so.
    return ref;
  }
};

/**
 * recall for a work-only thread: personal memory paths refuse and drop out of search hits, and the conversation archive
 * stays inside this thread (other threads hold the user's personal talk).
 */
export function workRecall(tool: NeutralTool, threadId: string | undefined, memory?: Pick<OkfMemory, "current">): NeutralTool {
  return {
    ...tool,
    run: async (args) => {
      const a = args as { source?: string; path?: string; all_threads?: boolean; thread?: string };
      const source = a.source ?? "conversation";
      if (source === "memory" && typeof a.path === "string" && isPersonalPath(placeOf(memory, a.path))) return { error: PERSONAL_REFUSAL };
      if (source === "conversation" && (a.all_threads === true || (a.thread !== undefined && a.thread !== threadId)))
        return { error: "this chat is the company Slack: only its own conversation can be searched here (other chats hold the user's personal talk)" };
      const result = await tool.run(args);
      if (source === "memory" && Array.isArray(result)) return result.filter((hit) => !(typeof (hit as { path?: unknown })?.path === "string" && isPersonalPath((hit as { path: string }).path)));
      return result;
    },
  };
}

/** For the user's other chats: let one personal memory note into the company Slack DM after the user said yes. */
export const workShareTool = (memory: OkfMemory | undefined): NeutralTool => def(
  "work_share",
  "Let one personal memory note (finance, mail, taste, private notes and the like) be read in the user's company Slack DM, after the user allowed it in this chat when that Slack conversation asked. path: the memory path (e.g. taste/vn/x.md). Lasts a day. Only for what the user explicitly allowed.",
  { path: STR },
  ({ path }) => {
    const at = placeOf(memory, path);
    shareWithWork(at);
    return { shared: at };
  },
);
