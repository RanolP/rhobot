import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { XPost } from "./x-search.ts";

/**
 * A one-time import of the user's X bookmark backlog, pulled page by page through the Grok Bot bridge so the full list never
 * passes through an agent's context while it is sorted into groups. It is a staging copy, not a mirror: new bookmarks are
 * read with x_bookmarks as they come, and triaged ones live on in memory notes. A side state file keeps the next page token
 * so the import resumes across calls (each page is one 20-40 second Bot run).
 */
export type BookmarkPage = { posts: XPost[]; next?: string };
type ImportState = { next?: string; done?: boolean; updatedAt?: string };

const idOf = (url: string) => /status\/(\d+)/.exec(url)?.[1];

export function readBookmarks(file: string): (XPost & { id: string })[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as XPost & { id: string });
}

/** Compact rows of the imported copy for an agent to read in slices. */
export function localBookmarks(file: string, options: { offset?: number; limit?: number; query?: string }): { total: number; matched: number; rows: { i: number; id: string; url: string; author?: string; date?: string; text: string }[] } {
  const all = readBookmarks(file);
  const words = (options.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const hits = all.map((b, i) => ({ b, i })).filter(({ b }) => words.every((w) => `${b.author ?? ""} ${b.name ?? ""} ${b.text ?? ""}`.toLowerCase().includes(w)));
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.max(1, Math.min(200, options.limit ?? 50));
  return { total: all.length, matched: hits.length, rows: hits.slice(offset, offset + limit).map(({ b, i }) => ({ i, id: b.id, url: b.url, author: b.author, date: b.date, text: (b.text ?? "").slice(0, 280) })) };
}

function writeAtomic(file: string, text: string): void {
  writeFileSync(`${file}.tmp`, text);
  renameSync(`${file}.tmp`, file);
}

/** Pulls up to `pages` more pages, resuming from the saved token until X has no more. Returns progress, never the posts. */
export async function importBookmarks(
  file: string,
  fetchPage: (next?: string) => Promise<BookmarkPage>,
  options: { pages: number; now?: () => number },
): Promise<{ added: number; total: number; pages: number; finished: boolean; oldest?: string }> {
  const stateFile = `${file}.state.json`;
  const state: ImportState = existsSync(stateFile) ? (JSON.parse(readFileSync(stateFile, "utf8")) as ImportState) : {};
  const all = readBookmarks(file);
  if (state.done) return { added: 0, total: all.length, pages: 0, finished: true, oldest: all.at(-1)?.date };
  const known = new Set(all.map((b) => b.id));
  const older: (XPost & { id: string })[] = [];
  let next = state.next;
  let pages = 0;
  let finished = false;
  while (pages < options.pages) {
    const page = await fetchPage(next);
    pages++;
    for (const post of page.posts) {
      const id = idOf(post.url);
      if (id === undefined || known.has(id)) continue;
      known.add(id);
      older.push({ ...post, id });
    }
    next = page.next;
    finished = !next;
    // Saved after every page: a caller that gives up on a long call (tool timeout) keeps what was already pulled.
    const sofar = [...all, ...older];
    writeAtomic(file, sofar.map((b) => JSON.stringify(b)).join("\n") + (sofar.length ? "\n" : ""));
    writeAtomic(stateFile, JSON.stringify({ next, done: finished, updatedAt: new Date((options.now ?? Date.now)()).toISOString() }));
    if (finished) break;
  }
  const merged = [...all, ...older];
  return { added: older.length, total: merged.length, pages, finished, oldest: merged.at(-1)?.date };
}
