import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { EventInput } from "../orchestrator/event.ts";
import type { Rule } from "../orchestrator/pipeline.ts";
import type { SourceStatus } from "./status.ts";

export type GithubSource = { everyMin: number; reasons?: string[]; repos?: string[] };
export const GITHUB_SOURCE = "GitHub";
export const GITHUB_EVENT = "github.notification";
const PAGE = 50;
const KEEP_SEEN = 500;
const LOGIN_HINT = "run gh auth login";

export type GhResult = { code: number | null; stdout: string; stderr: string; missing?: boolean };
/** Runs gh with these arguments. The gh CLI holds the credentials; rhobot never reads or stores a token. */
export type GhRunner = (args: string[]) => Promise<GhResult>;

export const runGh: GhRunner = (args) =>
  new Promise((resolve) => {
    const child = spawn("gh", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c));
    child.stderr.on("data", (c: Buffer) => (stderr += c));
    child.on("error", (error) => resolve({ code: null, stdout, stderr: error.message, missing: (error as NodeJS.ErrnoException).code === "ENOENT" }));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });

type State = { lastSeen: string; seen: { [id: string]: string } };
type Raw = { id?: string; reason?: string; updated_at?: string; subject?: { title?: string; type?: string; url?: string | null }; repository?: { full_name?: string; html_url?: string } };

/** https://api.github.com/repos/o/r/pulls/12 -> https://github.com/o/r/pull/12; no extra request. */
export function htmlUrl(apiUrl: string | null | undefined, repoHtml: string | undefined): string | undefined {
  if (!apiUrl) return repoHtml;
  const m = /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/(pulls|issues|commits|releases)\/(.+)$/.exec(apiUrl);
  if (!m) return apiUrl;
  const kind = m[2] === "pulls" ? "pull" : m[2] === "releases" ? "releases/tag" : m[2];
  return `https://github.com/${m[1]}/${kind}/${m[3]}`;
}

/**
 * Event source: asks `gh api notifications` every everyMin minutes (the first poll right at start) and emits github.notification
 * { id, reason, repo, type, title, url, updatedAt } oldest first for each notification updated since the last poll that passes the reasons and repos filters.
 * The first poll only records the baseline. State (last-seen time and the updated_at seen per notification) is saved after emitting,
 * so a crash in between repeats an event rather than losing it. A failed poll leaves the state as it was; gh missing or logged out reads "run gh auth login".
 */
export class GithubWatch {
  readonly #file: string;
  readonly #emit: (input: EventInput) => void;
  readonly #log: (message: string) => void;
  readonly #gh: GhRunner;
  readonly #now: () => Date;
  #state: State | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;
  #key = "";
  #source: GithubSource | undefined;
  #polling = false;
  #stopped = false;
  #last: { at: string; error?: string } | undefined;

  constructor(options: { stateFile: string; emit: (input: EventInput) => void; log: (message: string) => void; gh?: GhRunner; now?: () => Date }) {
    this.#now = options.now ?? (() => new Date());
    this.#file = options.stateFile;
    this.#emit = options.emit;
    this.#log = options.log;
    this.#gh = options.gh ?? runGh;
    try {
      this.#state = JSON.parse(readFileSync(this.#file, "utf8")) as State;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.#log(`github state ${this.#file} unreadable, starting from a baseline: ${(error as Error).message}`);
    }
  }

  /** Polls now and every everyMin; undefined stops polling. */
  configure(source: GithubSource | undefined): void {
    const key = source ? JSON.stringify(source) : "";
    if (key === this.#key) return;
    clearInterval(this.#timer);
    this.#timer = undefined;
    this.#key = key;
    this.#source = source;
    if (!source) return;
    this.#timer = setInterval(() => void this.poll(source), source.everyMin * 60_000).unref();
    void this.poll(source);
  }

  stop(): void {
    this.#stopped = true;
    this.configure(undefined);
  }

  status(): SourceStatus[] {
    if (!this.#source) return [];
    return [{ source: GITHUB_SOURCE, target: "notifications", ...(this.#last ? { lastPollAt: this.#last.at } : {}), ...(this.#last?.error === undefined ? {} : { lastError: this.#last.error }) }];
  }

  /** One poll; never throws, and overlapping polls are skipped. */
  async poll(source: GithubSource): Promise<void> {
    if (this.#polling) return;
    this.#polling = true;
    const fail = (shown: string, logged: string) => {
      this.#log(logged);
      this.#last = { at: new Date().toISOString(), error: shown };
    };
    try {
      const args = ["api", "--method", "GET", "notifications", "-f", `per_page=${PAGE}`, ...(this.#state ? ["-f", `since=${this.#state.lastSeen}`] : [])];
      const result = await this.#gh(args);
      if (this.#stopped) return;
      if (result.missing) return fail(LOGIN_HINT, `github: gh is not installed (${result.stderr.slice(0, 200)}); install it and ${LOGIN_HINT}`);
      if (result.code !== 0) {
        const detail = `github: gh ${args.join(" ")} exited ${result.code}: ${result.stderr.slice(0, 200)}`;
        return fail(/gh auth login|not logged in|authentication/i.test(result.stderr) || result.code === 4 ? LOGIN_HINT : detail, detail);
      }
      let rows: Raw[];
      try {
        const json = JSON.parse(result.stdout) as unknown;
        if (!Array.isArray(json)) throw new Error("not a JSON array");
        rows = json as Raw[];
      } catch (error) {
        return fail(`gh returned unreadable output: ${(error as Error).message}`, `github: gh ${args.join(" ")} returned unreadable output (${(error as Error).message}): ${result.stdout.slice(0, 200)}`);
      }
      if (rows.length >= PAGE) this.#log(`github: ${rows.length} notifications in one page, the oldest may be missed`);
      const next: State = { lastSeen: this.#state?.lastSeen ?? this.#now().toISOString(), seen: { ...this.#state?.seen } };
      const fresh = this.#state ? rows.filter((r) => typeof r.id === "string" && typeof r.updated_at === "string" && next.seen[r.id] !== r.updated_at && r.updated_at >= next.lastSeen).sort((a, b) => (a.updated_at as string).localeCompare(b.updated_at as string)) : [];
      for (const row of fresh) {
        const repo = row.repository?.full_name ?? "";
        if (source.reasons && !source.reasons.includes(row.reason ?? "")) continue;
        if (source.repos && !source.repos.includes(repo)) continue;
        this.#emit({
          type: GITHUB_EVENT,
          payload: { id: row.id, reason: row.reason ?? "", repo, type: row.subject?.type ?? "", title: row.subject?.title ?? "", url: htmlUrl(row.subject?.url, row.repository?.html_url) ?? "", updatedAt: row.updated_at },
        });
      }
      for (const row of rows) {
        if (typeof row.id !== "string" || typeof row.updated_at !== "string") continue;
        delete next.seen[row.id]; // re-insert last so the oldest entries are the ones dropped below
        next.seen[row.id] = row.updated_at;
        if (row.updated_at > next.lastSeen) next.lastSeen = row.updated_at;
      }
      for (const id of Object.keys(next.seen).slice(0, Math.max(0, Object.keys(next.seen).length - KEEP_SEEN))) delete next.seen[id];
      this.#state = next;
      mkdirSync(dirname(this.#file), { recursive: true });
      writeFileSync(`${this.#file}.tmp`, JSON.stringify(next));
      renameSync(`${this.#file}.tmp`, this.#file);
      this.#last = { at: new Date().toISOString() };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#log(`github: ${message}`);
      this.#last = { at: new Date().toISOString(), error: message };
    } finally {
      this.#polling = false;
    }
  }
}

/** Official rule: notifications about one subject are held until quietMs without news (or maxWaitMs since the first), then arrive as one batch. */
export function githubDebounce(quietMs = 60_000, maxWaitMs = 600_000): Rule {
  return {
    name: "github-debounce",
    evaluate: (event) => {
      const url = (event.payload as { url?: unknown } | null)?.url;
      return event.type === GITHUB_EVENT && typeof url === "string" && url !== "" ? { key: `github:${url}`, quietMs, maxWaitMs } : "pass";
    },
  };
}
