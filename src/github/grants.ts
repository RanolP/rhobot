import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** The grant question's options; the first allows. */
export const GRANT_CHOICES = ["허용", "거부"] as const;

/** reasons: why a repo was allowed without the user (the agent's own trust assessment), kept for review. */
type State = { allowed: string[]; pending: Record<string, string>; reasons?: Record<string, { why: string; at: string }> };

/**
 * Per-repository permission: a repo is usable only once it was allowed. For reads the agent assesses trust itself and
 * grants with a reason (grant); for code tasks the first call stages a decision request and the user's answer (resolve) grants it or not.
 * Repo names compare case-insensitively, as GitHub does. Saved after every change.
 */
export class GithubGrants {
  readonly #file: string;
  #state: State;

  constructor(file: string) {
    this.#file = file;
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<State>;
      this.#state = {
        allowed: Array.isArray(raw.allowed) ? raw.allowed.filter((r): r is string => typeof r === "string") : [],
        pending: typeof raw.pending === "object" && raw.pending !== null ? raw.pending : {},
        ...(typeof raw.reasons === "object" && raw.reasons !== null ? { reasons: raw.reasons } : {}),
      };
    } catch {
      this.#state = { allowed: [], pending: {} };
    }
  }

  #save(): void {
    mkdirSync(dirname(this.#file), { recursive: true });
    writeFileSync(`${this.#file}.tmp`, JSON.stringify(this.#state));
    renameSync(`${this.#file}.tmp`, this.#file);
  }

  allowed(repo: string): boolean {
    return this.#state.allowed.includes(repo.toLowerCase());
  }

  /** Every allowed repo (lowercased). */
  list(): string[] {
    return [...this.#state.allowed];
  }

  /** The request already asking about repo, if any, so a repeated call does not ask twice. */
  pendingFor(repo: string): string | undefined {
    return Object.entries(this.#state.pending).find(([, r]) => r === repo.toLowerCase())?.[0];
  }

  stage(requestId: string, repo: string): void {
    this.#state.pending[requestId] = repo.toLowerCase();
    this.#save();
  }

  /** Allow repo on the agent's own trust assessment (why), without asking the user; why is kept beside the grant. */
  grant(repo: string, why: string, at: string = new Date().toISOString()): void {
    const key = repo.toLowerCase();
    if (!this.#state.allowed.includes(key)) this.#state.allowed.push(key);
    this.#state.reasons = { ...this.#state.reasons, [key]: { why, at } };
    this.#save();
  }

  /** Why the agent allowed repo itself (undefined when the user allowed it or it is not allowed). */
  reason(repo: string): string | undefined {
    return this.#state.reasons?.[repo.toLowerCase()]?.why;
  }

  /** The user's answer to requestId: returns the repo it was about (undefined when requestId is not a grant request). */
  resolve(requestId: string, allow: boolean): string | undefined {
    const repo = this.#state.pending[requestId];
    if (repo === undefined) return undefined;
    delete this.#state.pending[requestId];
    if (allow && !this.#state.allowed.includes(repo)) this.#state.allowed.push(repo);
    this.#save();
    return repo;
  }
}
