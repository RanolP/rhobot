import { keepNothing, type Keep, type KeptMap } from "../durable/kept.ts";
import { runGh, type GhRunner } from "../sources/github.ts";

export type IssueDraft = { key: string; title: string; body: string };
type Batch = { threadId: string; repo: string; issues: IssueDraft[] };
export type IssuesFiled = { repo: string; ok: boolean; created: { key: string; title: string; url: string; rewritten?: true }[]; error?: string; notCreated?: string[] };

export const ISSUES_FILED_EVENT = "github.issues_filed";
/** The question's options; the first approves. */
export const ISSUE_CHOICES = ["등록", "안 함"] as const;

/** Whether a draft rewrites an issue that exists: its key is the number, `#68`. */
export const isRewrite = (draft: Pick<IssueDraft, "key">): boolean => draft.key.startsWith("#");

/** Issues of a draft note: each starts at a heading `# KEY. title`, or `# #68. title` for one that exists (outside code fences), and runs to the next one; text before the first is the note's own. */
export function parseIssues(text: string): IssueDraft[] {
  const issues: { key: string; title: string; lines: string[] }[] = [];
  let fence = false;
  for (const line of text.split("\n")) {
    if (/^\s*```/.test(line)) fence = !fence;
    const head = fence ? null : /^# ([A-Z][A-Z0-9]*|#[1-9]\d*)\. (.+)$/.exec(line);
    if (head !== null) issues.push({ key: head[1]!, title: head[2]!.trim(), lines: [] });
    else issues.at(-1)?.lines.push(line);
  }
  const keys = issues.map((i) => i.key);
  const twice = keys.find((k, i) => keys.indexOf(k) !== i);
  if (twice !== undefined) throw new Error(`two issues have the key ${twice}`);
  if (issues.length === 0) throw new Error("no issue in the note: each needs a heading `# KEY. title` (KEY: capital letters, or #68 to rewrite that issue)");
  return issues.map(({ key, title, lines }) => ({ key, title, body: lines.join("\n").trim() }));
}

/** body with each `#KEY` of the batch as its issue number; anything else (#59, #[attr]) stays. */
export const linkIssues = (body: string, numbers: ReadonlyMap<string, string>): string =>
  body.replace(/#([A-Z][A-Z0-9]*)\b/g, (all, key: string) => (numbers.has(key) ? `#${numbers.get(key)!}` : all));

/** Files drafted issues on GitHub, only from the user's answer to the staged question (never from the model). */
export class GithubIssues {
  readonly #staged: KeptMap<Batch>;
  readonly #gh: GhRunner;

  /** keep: the answer may come after a restart. */
  constructor(options: { keep?: Keep; gh?: GhRunner } = {}) {
    this.#staged = (options.keep ?? keepNothing)("github-issues", 20);
    this.#gh = options.gh ?? runGh;
  }

  stage(requestId: string, batch: Batch): void {
    this.#staged.set(requestId, batch);
  }

  /** The user's answer. Undefined when the id is not one of these questions; onDone gets the outcome of an approved one. */
  resolve(requestId: string, approved: boolean, onDone: (threadId: string, filed: IssuesFiled) => void): Promise<void> | undefined {
    const batch = this.#staged.get(requestId);
    if (batch === undefined) return undefined;
    this.#staged.delete(requestId);
    if (!approved) return Promise.resolve();
    return this.#file(batch).then((filed) => onDone(batch.threadId, filed));
  }

  async #run(args: string[]): Promise<string> {
    const r = await this.#gh(args);
    if (r.code !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} exited ${String(r.code)}: ${(r.stderr || r.stdout).slice(0, 500)}`);
    return r.stdout;
  }

  /** Creates or rewrites them in order, then rewrites the bodies that name one another: a number exists only once its issue does. */
  async #file({ repo, issues }: Batch): Promise<IssuesFiled> {
    const numbers = new Map<string, string>();
    const created: IssuesFiled["created"] = [];
    try {
      for (const { key, title, body } of issues) {
        const rewrite = isRewrite({ key });
        const out = await this.#run(["issue", ...(rewrite ? ["edit", key.slice(1)] : ["create"]), "--repo", repo, "--title", title, "--body", body]);
        const url = /https:\/\/\S+\/issues\/(\d+)/.exec(out);
        if (url === null) throw new Error(`gh issue ${rewrite ? "edit" : "create"} gave no issue address: ${out.slice(0, 200)}`);
        numbers.set(key, url[1]!);
        created.push({ key, title, url: url[0], ...(rewrite ? { rewritten: true as const } : {}) });
      }
      for (const { key, body } of issues) {
        const linked = linkIssues(body, numbers);
        if (linked !== body) await this.#run(["issue", "edit", numbers.get(key)!, "--repo", repo, "--body", linked]);
      }
      return { repo, ok: true, created };
    } catch (error) {
      const notCreated = issues.filter((i) => !numbers.has(i.key)).map((i) => i.key);
      return { repo, ok: false, created, notCreated, error: error instanceof Error ? error.message : String(error) };
    }
  }
}
