/**
 * Repo mentions in chat text: `@owner/repo`. The chat page offers them by autocomplete, shows them as chips, and a sent
 * message carries the repos it mentions in its payload (mentions) so the thread knows which repositories are meant.
 */
const MENTION = /(?<![\w@./-])@([A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]*[A-Za-z0-9_-])/g;

export type RepoMention = { kind: "github-repo"; repo: string };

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

/** Already HTML-escaped text with each mention wrapped in a chip; escaping leaves @, /, letters, digits, ".", "-" and "_" as they are. */
export function chipMentions(escaped: string): string {
  return escaped.replace(
    MENTION,
    (whole, repo: string) =>
      `<a class="mention" data-repo="${repo}" href="https://github.com/${repo}" target="_blank" rel="noopener noreferrer" title="GitHub repo ${repo}">${whole}</a>`,
  );
}
