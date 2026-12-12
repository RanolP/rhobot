import { createHash } from "node:crypto";

/** The question's options; the first applies. */
export const SHARED_WRITE_CHOICES = ["적용", "거부"] as const;

/**
 * The user's approval for one exact shared-prompt write (a block or skill edit) from a thread that read third-party text.
 * The approval binds to the tool name and its exact arguments, so the thread cannot get one edit approved and run another.
 * Kept in memory only: a restart forgets pending and approved writes, and the next call asks again.
 */
export class SharedWriteApprovals {
  readonly #pending = new Map<string, string>();
  readonly #approved = new Set<string>();

  static key(name: string, args: unknown): string {
    return createHash("sha256").update(`${name}\n${JSON.stringify(args)}`).digest("hex");
  }

  pendingFor(key: string): string | undefined {
    for (const [id, k] of this.#pending) if (k === key) return id;
    return undefined;
  }

  stage(requestId: string, key: string): void {
    this.#pending.set(requestId, key);
  }

  /** The user's answer; returns whether requestId was a shared-write request. */
  resolve(requestId: string, allow: boolean): boolean {
    const key = this.#pending.get(requestId);
    if (key === undefined) return false;
    this.#pending.delete(requestId);
    if (allow) this.#approved.add(key);
    return true;
  }

  /** Put an approval back (the approved write failed and may be retried as is). */
  grant(key: string): void {
    this.#approved.add(key);
  }

  /** True once per approval: the approved write runs once. */
  consume(key: string): boolean {
    return this.#approved.delete(key);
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
