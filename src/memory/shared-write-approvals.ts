import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** A shared-prompt write as the model called it (intent left out): what an approval applies to. */
export interface SharedWriteCall { tool: string; args: Record<string, unknown> }

/** The question's options; the first applies. */
export const SHARED_WRITE_CHOICES = ["적용", "거부"] as const;

/**
 * The user's approval for one exact shared-prompt write (a block or skill edit) from a thread that read third-party text.
 * The approval binds to the tool name and its exact arguments, so the thread cannot get one edit approved and run another.
 * Persisted (persistTo) so a restart between the question and the answer, such as a deploy, does not lose the request:
 * a lost one made the user's "적용" bind to nothing and the next call ask the same thing again.
 */
export class SharedWriteApprovals {
  readonly #pending = new Map<string, string>();
  readonly #approved = new Set<string>();
  /**
   * The exact call each pending request asks about. A session handoff between the question and the answer lost the
   * arguments, so the retry could not reproduce them and asked the user again; the answer now carries them back.
   */
  readonly #calls = new Map<string, SharedWriteCall>();
  #file: string | undefined;

  /** Load the saved state from file and save every change there (tmp+rename). */
  persistTo(file: string): void {
    this.#file = file;
    try {
      const saved = JSON.parse(readFileSync(file, "utf8")) as { pending?: [string, string][]; approved?: string[]; calls?: [string, SharedWriteCall][] };
      for (const [id, key] of saved.pending ?? []) this.#pending.set(id, key);
      for (const [id, call] of saved.calls ?? []) this.#calls.set(id, call);
      for (const key of saved.approved ?? []) this.#approved.add(key);
    } catch {
      // No file yet (or unreadable): start empty.
    }
  }

  #save(): void {
    if (this.#file === undefined) return;
    mkdirSync(dirname(this.#file), { recursive: true });
    writeFileSync(`${this.#file}.tmp`, JSON.stringify({ pending: [...this.#pending], approved: [...this.#approved], calls: [...this.#calls] }));
    renameSync(`${this.#file}.tmp`, this.#file);
  }

  static key(name: string, args: unknown): string {
    return createHash("sha256").update(`${name}\n${JSON.stringify(args)}`).digest("hex");
  }

  pendingFor(key: string): string | undefined {
    for (const [id, k] of this.#pending) if (k === key) return id;
    return undefined;
  }

  stage(requestId: string, key: string, call?: SharedWriteCall): void {
    this.#pending.set(requestId, key);
    if (call !== undefined) this.#calls.set(requestId, call);
    this.#save();
  }

  /** The exact call a pending request asks about, read before resolve() drops it. */
  call(requestId: string): SharedWriteCall | undefined {
    return this.#calls.get(requestId);
  }

  /** The user's answer; returns whether requestId was a shared-write request. */
  resolve(requestId: string, allow: boolean): boolean {
    const key = this.#pending.get(requestId);
    if (key === undefined) return false;
    this.#pending.delete(requestId);
    this.#calls.delete(requestId);
    if (allow) this.#approved.add(key);
    this.#save();
    return true;
  }

  /** Put an approval back (the approved write failed and may be retried as is). */
  grant(key: string): void {
    this.#approved.add(key);
    this.#save();
  }

  /** True once per approval: the approved write runs once. */
  consume(key: string): boolean {
    const had = this.#approved.delete(key);
    if (had) this.#save();
    return had;
  }
}

export const sharedWriteApprovals = new SharedWriteApprovals();

/**
 * The approval question: the direction only (the agent's intent line), not the raw text, since the user confirms where
 * rhobot is heading and leaves the wording to it. Without an intent it names just the target.
 */
export function sharedWriteQuestion(name: string, args: Record<string, unknown>, intent?: string): string {
  const target = typeof args["name"] === "string" ? `${args["name"]} 스킬` : typeof args["label"] === "string" ? `${args["label"]} 기억` : name;
  const line = intent?.trim() ? intent.trim().slice(0, 300) : `${target}을 고치려 해.`;
  return `${target}: ${line} 이 방향으로 바꿔도 돼?`;
}
