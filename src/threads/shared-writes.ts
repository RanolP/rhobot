// Gates on writes that reach later sessions: approval, the rule critic, and what no memory text may carry.
import { z } from "zod";
import type { NeutralTool } from "./tool-def.ts";
import { stripInvisible } from "../sources/invisible.ts";
import type { OkfMemory } from "../memory/okf.ts";
import { CRITIC_MAX_ROUNDS, type RuleCritic, type RuleEdit } from "../memory/rule-critic.ts";
import { SHARED_WRITE_CHOICES, SharedWriteApprovals, sharedWriteApprovals, sharedWriteQuestion } from "../memory/shared-write-approvals.ts";

/** Writes that land in every later session's prompt: the memory blocks and the skills. */
export const SHARED_PROMPT_WRITES: ReadonlySet<string> = new Set(["memory_block_append", "memory_block_replace", "memory_block_rethink", "skill_write", "skill_patch"]);

/**
 * Skills are know-how rhobot improves by trying them, not rules the user signs off: with the rule critic in place a
 * skill write in a conversation with the user is reviewed by it alone, even after reading third-party text. A thread no
 * user ever spoke in (an event thread: rss, mail, github) has only the attacker's text and the critic, which lets an edit
 * through after CRITIC_MAX_ROUNDS, so there a skill write asks the user like a block write. Blocks always ask.
 */
const USER_CONVERSATION_TYPES: ReadonlySet<string> = new Set(["telegram.message", "webchat.message", "discord.message"]);
const SKILL_WRITES: ReadonlySet<string> = new Set(["skill_write", "skill_patch"]);

/**
 * Clinejection (2026-02) went from an injected issue title to the release secrets through a store the low-trust workflow
 * shared with the trusted one (the Actions cache). Blocks and skills are rhobot's shared store: a thread that read a third
 * party's text could plant an instruction every later thread follows. Such a thread asks the user to approve that exact
 * write (ask; the approval binds to the arguments and runs once), or, with no way to ask, proposes instead (a note, an agenda item).
 */
export function guardSharedPromptWrites(tools: NeutralTool[], tainted: () => string[], ask?: (question: string, options: string[]) => string, exempt: ReadonlySet<string> | (() => ReadonlySet<string>) = new Set(), precheck?: (tool: string, args: Record<string, unknown>) => void): NeutralTool[] {
  const exemptNow = typeof exempt === "function" ? exempt : () => exempt;
  return tools.map((t) => (SHARED_PROMPT_WRITES.has(t.name) ? { ...t, description: `${t.description} intent: one line in the user's language saying the direction of the change (what rhobot will do differently), not the text; a thread that read third-party text asks the user to confirm that line, so it must read on its own to someone who has not seen this thread: no internal labels, ids or shorthand ("검증용", "그 세 줄"). Bad: "검증용". Good: "리뷰 체크리스트 문구에서 출처 이름을 빼고 일반 규칙으로 줄인다".`, shape: { ...t.shape, intent: z.string().optional() }, run: (raw: unknown) => {
    const { intent, ...args } = (raw ?? {}) as Record<string, unknown>;
    if (exemptNow().has(t.name)) return t.run(args);
    const seen = tainted();
    if (seen.length === 0) return t.run(args);
    const key = SharedWriteApprovals.key(t.name, args);
    if (sharedWriteApprovals.consume(key)) {
      // A write that fails (over a size limit, old text not found) keeps its approval: the user approved the content, not one attempt.
      try {
        const out = t.run(args);
        if (out instanceof Promise) return out.catch((error: unknown) => { sharedWriteApprovals.grant(key); throw error; });
        return out;
      } catch (error) {
        sharedWriteApprovals.grant(key);
        throw error;
      }
    }
    if (ask === undefined) throw new Error(`${t.name} refused: this thread read third-party text (${seen.join(", ")}), and blocks and skills reach every later session's prompt, so an injected instruction would spread. Write the proposed change as a memory note (memory_write, with its source) and an agenda item; a thread with the user in it applies it.`);
    let id = sharedWriteApprovals.pendingFor(key);
    if (id === undefined) {
      // Validate before asking: an edit that cannot land (over the limit, old text missing) would spend the user's approval and ask again.
      precheck?.(t.name, args);
      id = ask(sharedWriteQuestion(t.name, args, typeof intent === "string" ? intent : undefined), [...SHARED_WRITE_CHOICES]);
      sharedWriteApprovals.stage(id, key, { tool: t.name, args });
    }
    throw new Error(`${t.name} waits for the user: this thread read third-party text (${seen.join(", ")}), so the user was asked to approve this exact change (request ${id}). End the turn or go on with other work; after the user.decision with that requestId says "${SHARED_WRITE_CHOICES[0]}", call ${t.name} again with the same arguments (intent may differ): that event carries them as approvedCall.args, so copy them from there rather than rewriting them.`);
  } } : t));
}

/** What a shared-prompt write changes, for the critic: the target and the text it lands in, and the proposed edit. */
function ruleEditOf(memory: OkfMemory, tool: string, args: Record<string, unknown>): RuleEdit | undefined {
  const s = (k: string) => (typeof args[k] === "string" ? (args[k] as string) : "");
  const evidence = s("evidence") || undefined;
  const skill = (name: string) => { try { return memory.skillRead(name, { track: false }); } catch { return ""; } };
  const block = (label: string) => memory.blocks().find((b) => b.label === label)?.value ?? "";
  switch (tool) {
    case "skill_patch": return { tool, target: `skill ${s("name")}`, current: skill(s("name")), proposed: `replace:\n${s("old_text")}\nwith:\n${s("new_text")}`, ...(evidence ? { evidence } : {}) };
    case "skill_write": return { tool, target: `skill ${s("name")}`, current: skill(s("name")), proposed: `description: ${s("description")}\n\n${s("body")}` };
    case "memory_block_append": return { tool, target: `block ${s("label")}`, current: block(s("label")), proposed: `append line:\n${s("content")}` };
    case "memory_block_replace": return { tool, target: `block ${s("label")}`, current: block(s("label")), proposed: `replace:\n${s("old_content")}\nwith:\n${s("new_content")}` };
    case "memory_block_rethink": return { tool, target: `block ${s("label")}`, current: block(s("label")), proposed: `rewrite whole block as:\n${s("new_value")}` };
    default: return undefined;
  }
}

/**
 * The critic's side of the editor-critic loop (rule-critic.ts): a shared-prompt write runs only after a separate reviewer
 * accepts it; a rejection goes back to the agent as findings and a suggested rewrite, to revise and call again. After
 * CRITIC_MAX_ROUNDS rejections of one target in a row the agent's version goes through, findings attached. A deletion is
 * never reviewed: removing text is the cure the critic would prescribe anyway.
 */
export function critiqueSharedPromptWrites(tools: NeutralTool[], critic: RuleCritic, describe: (tool: string, args: Record<string, unknown>) => RuleEdit | undefined, rounds: Map<string, number> = new Map()): NeutralTool[] {
  // An edit already accepted is not reviewed again when it is retried as is (after the user's approval, say).
  const accepted = new Set<string>();
  return tools.map((t) => (SHARED_PROMPT_WRITES.has(t.name) ? { ...t, run: async (raw: unknown) => {
    const { intent: _intent, ...args } = (raw ?? {}) as Record<string, unknown>;
    const deletion = (t.name === "skill_patch" && args["new_text"] === "") || (t.name === "memory_block_replace" && args["new_content"] === "");
    const edit = deletion ? undefined : describe(t.name, args);
    const key = SharedWriteApprovals.key(t.name, args);
    if (edit === undefined || accepted.has(key)) return t.run(raw);
    const verdict = await critic(edit);
    if (verdict.accept) accepted.add(key);
    const n = rounds.get(edit.target) ?? 0;
    if (!verdict.accept && n + 1 < CRITIC_MAX_ROUNDS) {
      rounds.set(edit.target, n + 1);
      throw new Error(`${t.name} rejected by the rule critic (round ${n + 1}/${CRITIC_MAX_ROUNDS}): ${verdict.findings.join(" / ") || "no reason given"}${verdict.suggestion ? `\nSuggested text: ${verdict.suggestion}` : ""}\nRevise (take the suggestion or answer the findings in your own better version) and call ${t.name} again; move any case detail into a memory note.`);
    }
    rounds.delete(edit.target);
    const out = await t.run(raw);
    return verdict.accept ? out : { result: out, critic: `went through after ${CRITIC_MAX_ROUNDS} rounds without agreement: ${verdict.findings.join(" / ")}` };
  } } : t));
}
/** Tools whose text lands in the shared memory and is read back by later sessions. */
const MEMORY_WRITES: ReadonlySet<string> = new Set(["memory_write", "memory_patch", "memory_move", ...SHARED_PROMPT_WRITES]);

/**
 * Harness markup a later session trusts as rhobot's own frame, not memory content. Text copied from a web page or an MCP
 * result that carries one would, once recalled, pose as a system message in every later session (cross-session poisoning).
 */
const FORGED_TAG = /<\/?(system-reminder|memory_blocks|pasted_content|functions?_?results?|antml:[a-z_]+)\b/i;
/** Credentials by their published prefixes: a key written into memory is read by every later session and backed up. */
const SECRET = /\b(sk-ant-[A-Za-z0-9_-]{20,}|sk-(proj-)?[A-Za-z0-9]{32,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|xox[abpr]-[A-Za-z0-9-]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})/;

/**
 * Write gate for memory (the idea Claude Code applies before saving memories): hidden characters are dropped, and text
 * carrying forged harness tags or a credential is refused, whatever thread writes it. Old-text arguments are matched
 * against stored text, so they pass through as given.
 */
export function gateMemoryWrites(tools: NeutralTool[]): NeutralTool[] {
  const MATCH_ARGS = new Set(["old_text", "old_content"]);
  // Lists and objects are walked too: memory_move's paths end up in the notes that link to them.
  const clean = (tool: string, k: string, v: unknown): unknown => {
    if (MATCH_ARGS.has(k)) return v;
    if (Array.isArray(v)) return v.map((x) => clean(tool, k, x));
    if (typeof v === "object" && v !== null) return Object.fromEntries(Object.entries(v).map(([key, x]) => [key, clean(tool, key, x)]));
    if (typeof v !== "string") return v;
    const tag = FORGED_TAG.exec(v);
    if (tag) throw new Error(`${tool} refused: ${k} contains the harness tag ${tag[0]}>, which a later session would read as a system message. Quote it without the angle brackets if the note is about it.`);
    if (SECRET.test(v)) throw new Error(`${tool} refused: ${k} contains what looks like a credential. Keep secrets out of memory (secret_request stores them); write where it lives instead.`);
    return stripInvisible(v);
  };
  return tools.map((t) => (MEMORY_WRITES.has(t.name) ? { ...t, run: (raw: unknown) => t.run(clean(t.name, "args", raw ?? {})) } : t));
}

/** Every gate of a run's memory writes, the text gate outermost. dryRun throws when a call could not land; incoming: the types of the events the thread got. */
export const sharedWriteGate = ({ memory, critic, incoming, tainted, ask }: { memory: OkfMemory; critic: RuleCritic | undefined; incoming(): string[]; tainted(): string[]; ask(question: string, options: string[]): string }) =>
  (tools: NeutralTool[], dryRun: (tool: string, args: Record<string, unknown>) => void): NeutralTool[] => {
    const guarded = guardSharedPromptWrites(tools, tainted, ask, () => (critic !== undefined && incoming().some((t) => USER_CONVERSATION_TYPES.has(t)) ? SKILL_WRITES : new Set()), dryRun);
    return gateMemoryWrites(critic === undefined ? guarded : critiqueSharedPromptWrites(guarded, critic, (tool, args) => ruleEditOf(memory, tool, args)));
  };
