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

const clip = (s: unknown, n: number): string => {
  const text = typeof s === "string" ? s : JSON.stringify(s);
  return text.length > n ? `${text.slice(0, n)}…` : text;
};

/** The approval question: what the write changes, shown in full enough for the user to judge it. */
export function sharedWriteQuestion(name: string, args: Record<string, unknown>, seen: string[]): string {
  const head = `외부 글(${seen.join(", ")})을 읽은 스레드가 모든 세션 프롬프트에 들어가는 ${name}을 하려 해. 이 내용 그대로 적용할까?`;
  const body = Object.entries(args).map(([k, v]) => `[${k}]\n${clip(v, 1200)}`).join("\n\n");
  return `${head}\n\n${clip(body, 3200)}`;
}
