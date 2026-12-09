import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** The grant question's options; the first allows. */
export const GRANT_CHOICES = ["허용", "거부"] as const;

type State = { allowed: string[]; pending: Record<string, string> };

/**
 * Per-repository read permission for the agent's GitHub tools: a repo is readable only after the user allowed it once.
 * The agent's first call on an unknown repo stages a decision request; the user's answer (resolve) grants it or not.
 * Repo names compare case-insensitively, as GitHub does. Saved after every change.
 */
export class GithubGrants {
  readonly #file: string;
  #state: State;

  constructor(file: string) {
    this.#file = file;
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<State>;
      this.#state = { allowed: Array.isArray(raw.allowed) ? raw.allowed.filter((r): r is string => typeof r === "string") : [], pending: typeof raw.pending === "object" && raw.pending !== null ? raw.pending : {} };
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
