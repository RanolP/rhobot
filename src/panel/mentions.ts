/**
 * Mentions in chat text: repos as `@owner/repo` and other threads as `#<thread id>` (8 hex). The chat page offers both
 * by autocomplete, shows them as chips, and a sent message carries what it mentions in its payload (mentions) so the
 * thread knows which repositories or threads are meant.
 */
const MENTION = /(?<![\w@./-])@([A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]*[A-Za-z0-9_-])/g;
/** A thread id after #; not after a word, &, / or # (an HTML entity, a URL fragment, a markdown heading) nor run on into a longer word. */
const THREAD = /(?<![\w&/#])#([0-9a-f]{8})(?![\w-])/g;

export type RepoMention = { kind: "github-repo"; repo: string };
export type ThreadMention = { kind: "thread"; id: string };

/** Every distinct repo mentioned in text, in order of first mention. */
export function repoMentions(text: string): RepoMention[] {
  const seen = new Set<string>();
  const out: RepoMention[] = [];
  for (const m of text.matchAll(MENTION)) {
    const repo = m[1] as string;
    if (seen.has(repo.toLowerCase())) continue;
    seen.add(repo.toLowerCase());
    out.push({ kind: "github-repo", repo });
  }
  return out;
}

/** Every distinct thread mentioned in text as #id, in order of first mention. */
export function threadMentions(text: string): ThreadMention[] {
  const seen = new Set<string>();
  const out: ThreadMention[] = [];
  for (const m of text.matchAll(THREAD)) {
    const id = m[1] as string;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ kind: "thread", id });
  }
  return out;
}

/** Already HTML-escaped text with each mention wrapped in a chip; escaping leaves @, #, /, letters, digits, ".", "-" and "_" as they are. */
export function chipMentions(escaped: string): string {
  return escaped
    .replace(
      MENTION,
      (whole, repo: string) =>
        `<a class="mention" data-repo="${repo}" href="https://github.com/${repo}" target="_blank" rel="noopener noreferrer" title="GitHub repo ${repo}">${whole}</a>`,
    )
    .replace(THREAD, (whole, id: string) => `<a class="mention" data-thread="${id}" href="/threads/${id}" title="Open the mentioned thread">${whole}</a>`);
}
