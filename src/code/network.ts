import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** The network question's options; the first allows. */
export const NETWORK_CHOICES = ["열어", "말아"] as const;

/** A host name, or *.host for its subdomains (the sandbox's allowedDomains syntax). No ports, paths or bare TLDs. */
const DOMAIN = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

type State = { repos: Record<string, string[]>; pending: Record<string, { repo: string; domains: string[] }> };

/** Not a domain: the shell may open local ports (dev servers, socket tests) and reach every server on this machine's localhost. */
export const LOCALHOST = "localhost";
/** Not a domain: the shell may use macOS file watching (FSEvents), which also reports paths changing outside the worktree, unreadable folders included. */
export const FILE_WATCH = "file-watch";
const isDomain = (entry: string): boolean => entry !== LOCALHOST && entry !== FILE_WATCH;

/** The sandbox's network options: the default domains plus the repo's own; local ports and file watching stay shut unless the repo lists them. */
export function sandboxNetwork(defaults: readonly string[], extra: readonly string[] = []): { allowedDomains: string[]; allowLocalBinding?: true; allowMachLookup?: string[] } {
  return {
    allowedDomains: [...new Set([...defaults, ...extra.filter(isDomain)])],
    ...(extra.includes(LOCALHOST) ? { allowLocalBinding: true as const } : {}),
    ...(extra.includes(FILE_WATCH) ? { allowMachLookup: ["com.apple.FSEvents"] } : {}),
  };
}

/** Lowercased, checked domains (or LOCALHOST, FILE_WATCH); throws on the first one that is not a host name. */
export function normalizeDomains(domains: string[]): string[] {
  const out: string[] = [];
  for (const raw of domains) {
    const d = raw.trim().toLowerCase();
    if (isDomain(d) && !DOMAIN.test(d)) throw new Error(`not a domain: ${JSON.stringify(raw)} (give a host like npm.company.com or *.company.com, localhost for local ports, or file-watch for file watching)`);
    if (!out.includes(d)) out.push(d);
  }
  return out;
}

/**
 * Per-repo extra domains a code task's sandboxed shell may reach, on top of the default list (package registries, GitHub):
 * like Claude Code cloud's per-environment allowed domains or Copilot's repo firewall list. Widening asks the user first
 * (stage, then resolve from the user.decision); narrowing applies at once. Repo names compare case-insensitively. Saved after every change.
 */
export class RepoNetwork {
  readonly #file: string;
  #state: State;

  constructor(file: string) {
    this.#file = file;
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<State>;
      this.#state = { repos: typeof raw.repos === "object" && raw.repos !== null ? raw.repos : {}, pending: typeof raw.pending === "object" && raw.pending !== null ? raw.pending : {} };
    } catch {
      this.#state = { repos: {}, pending: {} };
    }
  }

  #save(): void {
    mkdirSync(dirname(this.#file), { recursive: true });
    writeFileSync(`${this.#file}.tmp`, JSON.stringify(this.#state));
    renameSync(`${this.#file}.tmp`, this.#file);
  }

  /** repo's extra domains (empty when none). */
  domains(repo: string): string[] {
    return [...(this.#state.repos[repo.toLowerCase()] ?? [])];
  }

  /** Every repo with extra domains. */
  list(): Record<string, string[]> {
    return structuredClone(this.#state.repos);
  }

  /** Domains not yet allowed for repo, normalized (what a widening would add). */
  missing(repo: string, domains: string[]): string[] {
    const have = this.domains(repo);
    return normalizeDomains(domains).filter((d) => !have.includes(d));
  }

  stage(requestId: string, repo: string, domains: string[]): void {
    this.#state.pending[requestId] = { repo: repo.toLowerCase(), domains: normalizeDomains(domains) };
    this.#save();
  }

  /** The user's answer to requestId: adds the domains when allowed; undefined when requestId is not a network request. */
  resolve(requestId: string, allow: boolean): { repo: string; domains: string[] } | undefined {
    const p = this.#state.pending[requestId];
    if (p === undefined) return undefined;
    delete this.#state.pending[requestId];
    if (allow) this.#state.repos[p.repo] = [...new Set([...this.domains(p.repo), ...p.domains])];
    this.#save();
    return p;
  }

  /** Drops domains from repo at once; returns what is left. */
  remove(repo: string, domains: string[]): string[] {
    const key = repo.toLowerCase();
    const drop = normalizeDomains(domains);
    const left = this.domains(key).filter((d) => !drop.includes(d));
    if (left.length === 0) delete this.#state.repos[key];
    else this.#state.repos[key] = left;
    this.#save();
    return left;
  }
}
