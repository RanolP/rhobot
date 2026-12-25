import { runGh, type GhRunner } from "../sources/github.ts";

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const MAX_TEXT = 100_000;
const MAX_TREE = 2_000;
const MAX_SEARCH = 30;

/** owner/name, or an error the agent can correct. */
export function repoOf(repo: string): string {
  const trimmed = repo.trim().replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, "").replace(/\/+$/, "");
  if (!REPO.test(trimmed)) throw new Error(`repo must be owner/name, got "${repo}"`);
  return trimmed;
}

/** Each segment URL-encoded; "." and ".." segments are refused so a path cannot leave the repo's contents endpoint. */
function pathOf(path: string): string {
  // "." names the directory it stands in, so "." alone is the repository's root.
  const segments = path.split("/").filter((s) => s !== "" && s !== ".");
  if (segments.includes("..")) throw new Error(`path must not contain ".." segments: "${path}"`);
  return segments.map(encodeURIComponent).join("/");
}

function clip(text: string): string {
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n… (truncated at ${MAX_TEXT} of ${text.length} characters)` : text;
}

/** The part of a job log that explains its failure: the lines up to the last ##[error] (cleanup follows it), or the tail when none; timestamps and colors dropped. */
export function errorLog(log: string): string {
  const lines = log.split(/\r?\n/).map((l) => l.replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z ?/, "").replace(/\u001b\[[\d;?]*[A-Za-z]/g, ""));
  const last = lines.findLastIndex((l) => l.startsWith("##[error]"));
  const end = last === -1 ? lines.length : last + 1;
  return lines.slice(Math.max(0, end - 60), end).map((l) => `  | ${l.slice(0, 500)}`).join("\n");
}

/** Thrown before any request when the repo has not been allowed; the tool turns it into a grant request to the user. */
export class GithubGrantNeeded extends Error {
  readonly repo: string;
  constructor(repo: string) {
    super(`reading ${repo} needs the user's permission`);
    this.repo = repo;
  }
}

/**
 * Read-only GitHub access for the agent, through the gh CLI (which holds the credentials; rhobot never sees a token).
 * Every call is a GET; every method returns plain text an agent can read. With allowed, only repos it accepts are read,
 * and code search must name one.
 */
export class GithubReads {
  readonly #gh: GhRunner;
  readonly #allowed: ((repo: string) => boolean) | undefined;

  constructor(options: { gh?: GhRunner; allowed?: (repo: string) => boolean } = {}) {
    this.#gh = options.gh ?? runGh;
    this.#allowed = options.allowed;
  }

  #repo(input: string): string {
    const repo = repoOf(input);
    if (this.#allowed && !this.#allowed(repo)) throw new GithubGrantNeeded(repo);
    return repo;
  }

  async #text(endpoint: string, fields: Record<string, string> = {}, flags: string[] = []): Promise<string> {
    const args = ["api", "--method", "GET", endpoint, ...Object.entries(fields).flatMap(([k, v]) => ["-f", `${k}=${v}`]), ...flags];
    const result = await this.#gh(args);
    if (result.missing) throw new Error("gh is not installed; install it and run gh auth login");
    if (result.code !== 0) throw new Error(`gh api GET ${endpoint} exited ${result.code}: ${(result.stderr || result.stdout).slice(0, 500)}`);
    return result.stdout;
  }

  async #get(endpoint: string, fields: Record<string, string> = {}): Promise<unknown> {
    const text = await this.#text(endpoint, fields);
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error(`gh api GET ${endpoint} returned non-JSON: ${text.slice(0, 200)}`);
    }
  }

  /** Without run: the latest Actions runs, newest first (branch narrows them). With run: its jobs, and for each job that did not succeed the failed steps and the log around its errors. */
  async runs(repoInput: string, run?: number, branch?: string): Promise<string> {
    const repo = this.#repo(repoInput);
    type Run = { id?: unknown; name?: unknown; display_title?: unknown; head_branch?: unknown; head_sha?: unknown; status?: unknown; conclusion?: unknown; created_at?: unknown };
    const row = (r: Run) => [r.id, r.conclusion ?? r.status, r.name, r.head_branch, String(r.head_sha).slice(0, 7), r.created_at, r.display_title].map(String).join("  ");
    if (run === undefined) {
      const body = (await this.#get(`repos/${repo}/actions/runs`, { per_page: "30", ...(branch === undefined ? {} : { branch }) })) as { workflow_runs?: Run[] };
      const rows = (body.workflow_runs ?? []).map(row);
      return [`${repo}: ${rows.length} latest run(s)${branch === undefined ? "" : ` on ${branch}`}`, ...rows].join("\n");
    }
    const info = (await this.#get(`repos/${repo}/actions/runs/${run}`)) as Run;
    const body = (await this.#get(`repos/${repo}/actions/runs/${run}/jobs`, { per_page: "100" })) as { jobs?: { id?: unknown; name?: unknown; status?: unknown; conclusion?: unknown; steps?: { name?: unknown; conclusion?: unknown }[] }[] };
    const out = [row(info)];
    for (const job of body.jobs ?? []) {
      out.push(`- ${String(job.name)}: ${String(job.conclusion ?? job.status)}`);
      if (job.conclusion !== "failure" && job.conclusion !== "cancelled" && job.conclusion !== "timed_out") continue;
      const steps = (job.steps ?? []).filter((s) => s.conclusion === "failure" || s.conclusion === "cancelled" || s.conclusion === "timed_out").map((s) => String(s.name));
      if (steps.length > 0) out.push(`  stopped at: ${steps.join(", ")}`);
      // GitHub drops old logs, and a job that never started has none: say so and keep the rest of the answer.
      // Job logs carry color codes, which gh refuses to print without the flag; errorLog drops them.
      out.push(await this.#text(`repos/${repo}/actions/jobs/${String(job.id)}/logs`, {}, ["--allow-escape-sequences"]).then(errorLog, (error: unknown) => `  no log: ${error instanceof Error ? error.message : String(error)}`));
    }
    return clip(out.join("\n"));
  }

  async #defaultRef(repo: string): Promise<string> {
    const info = (await this.#get(`repos/${repo}`)) as { default_branch?: unknown };
    if (typeof info.default_branch !== "string") throw new Error(`repos/${repo} has no default_branch`);
    return info.default_branch;
  }

  /** Every file path of the repo at ref (default branch when absent), optionally only under prefix. */
  async tree(repoInput: string, ref?: string, prefix?: string): Promise<string> {
    const repo = this.#repo(repoInput);
    const at = ref ?? (await this.#defaultRef(repo));
    const body = (await this.#get(`repos/${repo}/git/trees/${encodeURIComponent(at)}`, { recursive: "1" })) as { tree?: { path?: unknown; type?: unknown; size?: unknown }[]; truncated?: unknown };
    const under = prefix === undefined ? "" : prefix.replace(/^\/+|\/+$/g, "");
    const rows = (body.tree ?? [])
      .filter((e) => typeof e.path === "string" && (under === "" || e.path === under || e.path.startsWith(`${under}/`)))
      .map((e) => (e.type === "tree" ? `${String(e.path)}/` : `${String(e.path)}${typeof e.size === "number" ? `  (${e.size} B)` : ""}`));
    const shown = rows.slice(0, MAX_TREE);
    const notes = [
      ...(rows.length > MAX_TREE ? [`… ${rows.length - MAX_TREE} more; narrow with prefix`] : []),
      ...(body.truncated === true ? ["(GitHub truncated this tree; narrow with prefix)"] : []),
    ];
    return [`${repo}@${at}${under ? ` under ${under}/` : ""}: ${rows.length} entries`, ...shown, ...notes].join("\n");
  }

  /** A file's text, or a directory's listing, at ref (default branch when absent). */
  async read(repoInput: string, path: string, ref?: string): Promise<string> {
    const repo = this.#repo(repoInput);
    const encoded = pathOf(path);
    const query = ref === undefined ? "" : `?ref=${encodeURIComponent(ref)}`;
    const body = await this.#get(`repos/${repo}/contents/${encoded}${query}`);
    if (Array.isArray(body)) {
      const rows = (body as { name?: unknown; type?: unknown; size?: unknown }[]).map((e) => (e.type === "dir" ? `${String(e.name)}/` : `${String(e.name)}${typeof e.size === "number" ? `  (${e.size} B)` : ""}`));
      return [`${repo}/${path} (directory, ${rows.length} entries)`, ...rows].join("\n");
    }
    const file = body as { type?: unknown; encoding?: unknown; content?: unknown; size?: unknown; target?: unknown; submodule_git_url?: unknown };
    if (file.type === "symlink") return `${repo}/${path} is a symlink to ${String(file.target)}`;
    if (file.type === "submodule") return `${repo}/${path} is a submodule: ${String(file.submodule_git_url)}`;
    if (file.type !== "file") throw new Error(`${repo}/${path}: unexpected content type ${String(file.type)}`);
    if (file.encoding !== "base64" || typeof file.content !== "string") throw new Error(`${repo}/${path} is too large for the contents API (${String(file.size)} B)`);
    const bytes = Buffer.from(file.content, "base64");
    if (bytes.subarray(0, 8000).includes(0)) return `${repo}/${path} is binary (${bytes.length} B)`;
    return clip(bytes.toString("utf8"));
  }

  /** Every file under a folder of the default branch, by its full path; an incomplete listing is an error. */
  async paths(repoInput: string, folder: string): Promise<string[]> {
    const repo = this.#repo(repoInput);
    const under = `${folder.replace(/^\/+|\/+$/g, "")}/`;
    const body = (await this.#get(`repos/${repo}/git/trees/${encodeURIComponent(await this.#defaultRef(repo))}`, { recursive: "1" })) as { tree?: { path?: unknown; type?: unknown }[]; truncated?: unknown };
    if (body.truncated === true) throw new Error(`GitHub truncated the tree of ${repo}; name the files of ${folder} one by one`);
    return (body.tree ?? []).flatMap((e) => (e.type === "blob" && typeof e.path === "string" && e.path.startsWith(under) ? [e.path] : []));
  }

  /** A text file whole and as stored; anything read() would describe or cut instead (directory, symlink, submodule, binary) is an error. */
  async file(repoInput: string, path: string): Promise<string> {
    const repo = this.#repo(repoInput);
    const file = (await this.#get(`repos/${repo}/contents/${pathOf(path)}`)) as { type?: unknown; encoding?: unknown; content?: unknown };
    if (file.type !== "file" || file.encoding !== "base64" || typeof file.content !== "string") throw new Error(`${repo}/${path} is not a file the contents API gives whole (${Array.isArray(file) ? "directory" : String(file.type)})`);
    const bytes = Buffer.from(file.content, "base64");
    if (bytes.includes(0)) throw new Error(`${repo}/${path} is binary`);
    return bytes.toString("utf8");
  }

  /** owner/name of the repositories the gh login works on (owned, collaborated, organization), most recently pushed first; at most 100. Not gated by allowed: names only, for mention autocomplete. */
  async repos(): Promise<string[]> {
    const body = await this.#get("user/repos", { per_page: "100", sort: "pushed", affiliation: "owner,collaborator,organization_member" });
    return Array.isArray(body) ? (body as { full_name?: unknown }[]).flatMap((r) => (typeof r.full_name === "string" ? [r.full_name] : [])) : [];
  }

  /** GitHub code search; repo narrows it to one repository. */
  async search(query: string, repoInput?: string): Promise<string> {
    if (query.trim() === "") throw new Error("query must not be empty");
    if (repoInput === undefined && this.#allowed) throw new Error("name the repo: search runs inside one allowed repository");
    // A query's own repo:/org:/user: qualifiers would widen it past the named repo.
    if (this.#allowed && /(^|\s)-?(repo|org|user):/i.test(query)) throw new Error("put the repository in repo, not as a qualifier in query");
    const q = repoInput === undefined ? query : `${query} repo:${this.#repo(repoInput)}`;
    const body = (await this.#get("search/code", { q, per_page: String(MAX_SEARCH) })) as { total_count?: unknown; incomplete_results?: unknown; items?: { path?: unknown; repository?: { full_name?: unknown } }[] };
    const items = body.items ?? [];
    // GitHub stops a slow search early and says so; a missing hit there is not proof of absence.
    const warn = body.incomplete_results === true ? ["warning: GitHub cut this search short (incomplete_results); a missing hit does not mean absent, narrow the query or read the files"] : [];
    return [`${String(body.total_count ?? items.length)} result(s) for ${q}`, ...warn, ...items.map((i) => `${String(i.repository?.full_name)}  ${String(i.path)}`)].join("\n");
  }
}
