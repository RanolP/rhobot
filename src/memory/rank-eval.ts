/**
 * Offline ranking experiment for memory search: replays the logged agent searches (OkfMemory access log) and asks which
 * ranker would have put the concept the agent then opened highest. Candidates are the logged hits, so every ranker
 * re-orders the same list. Coverage (how many query words a concept holds) stays the primary key in every ranker, as in
 * the live one; the variants differ only in the score within a coverage level.
 *
 * Caveats: the agent saw the baseline order, so opens lean toward its top (position bias). A ranker that beats baseline
 * here likely beats it live; one that ties may still be better. The log holds no sizes, so length uses today's: a note
 * that grew after it was opened counts as longer than it was, which works against the length ranker, not for it.
 */

export type LoggedHit = { path: string; covered: number; score: number; ts?: string };
export type AccessRow =
  | { at: string; kind: "search"; query: string; threadId?: string; hits: LoggedHit[] }
  | { at: string; kind: "read"; path: string; threadId?: string };

/** A search whose label is the first logged hit the same thread opened within the window, before its next search. */
export type Trial = { at: number; threadId: string; hits: LoggedHit[]; target: string };

export function parseRows(raw: unknown[]): AccessRow[] {
  const out: AccessRow[] = [];
  for (const r of raw) {
    if (typeof r !== "object" || r === null) continue;
    const o = r as Record<string, unknown>;
    if (typeof o["at"] !== "string") continue;
    if (o["kind"] === "search" && typeof o["query"] === "string" && Array.isArray(o["hits"])) out.push(o as AccessRow);
    else if (o["kind"] === "read" && typeof o["path"] === "string") out.push(o as AccessRow);
  }
  return out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

export function trials(rows: AccessRow[], windowMs = 30 * 60_000): { trials: Trial[]; searches: number; unopened: number; empty: number } {
  const out: Trial[] = [];
  let searches = 0;
  let unopened = 0;
  let empty = 0;
  rows.forEach((row, i) => {
    if (row.kind !== "search" || row.threadId === undefined) return;
    if (row.hits.length === 0) {
      empty++;
      return;
    }
    searches++;
    const at = Date.parse(row.at);
    const paths = new Set(row.hits.map((h) => h.path));
    let target: string | undefined;
    for (let j = i + 1; j < rows.length; j++) {
      const next = rows[j]!;
      if (Date.parse(next.at) - at > windowMs) break;
      if (next.threadId !== row.threadId) continue;
      if (next.kind === "search") break;
      if (paths.has(next.path)) {
        target = next.path;
        break;
      }
    }
    if (target === undefined) unopened++;
    else out.push({ at, threadId: row.threadId, hits: row.hits, target });
  });
  return { trials: out, searches, unopened, empty };
}

/**
 * What ranking by coverage saved over matching every word (the older search): partial counts searches whose best hit
 * holds only some of the words, which that search answered with nothing; partialOpened, those where the agent then opened
 * a hit. emptyByWords splits the searches that still find nothing by word count; emptyRecent is the latest such queries.
 */
export function coverage(raw: unknown[]): { partial: number; partialOpened: number; emptyByWords: Record<string, number>; emptyRecent: string[] } {
  const rows = parseRows(raw);
  const words = (query: string) => new Set(query.toLowerCase().split(/\s+/).filter((w) => w !== "")).size;
  const opened = new Set(trials(rows).trials.map((t) => t.hits));
  const emptyByWords: Record<string, number> = {};
  const empties: string[] = [];
  let partial = 0;
  let partialOpened = 0;
  for (const row of rows) {
    if (row.kind !== "search" || row.threadId === undefined) continue;
    const n = words(row.query);
    const best = row.hits[0];
    if (best === undefined) {
      const key = n >= 4 ? "4+" : String(n);
      emptyByWords[key] = (emptyByWords[key] ?? 0) + 1;
      empties.push(row.query);
    } else if (best.covered < n) {
      partial++;
      if (opened.has(row.hits)) partialOpened++;
    }
  }
  return { partial, partialOpened, emptyByWords, emptyRecent: empties.slice(-40) };
}

export type Ranker = { name: string; bonus: (hit: LoggedHit, size: number) => number };

/** The variants compared. Bonuses add to the lexical score, on a log scale so length cannot bury a far better match. */
export const RANKERS: Ranker[] = [
  { name: "baseline", bonus: () => 0 },
  // A long page holds any word many times over without being about it (BM25's length normalization).
  { name: "length", bonus: (_h, size) => -Math.log(Math.max(1, size)) },
];

export function rankOf(trial: Trial, ranker: Ranker, sizeOf: (path: string) => number, weight: number): number {
  const scored = trial.hits.map((h, i) => ({ h, i, s: h.score + weight * ranker.bonus(h, sizeOf(h.path)) }));
  scored.sort((a, b) => b.h.covered - a.h.covered || b.s - a.s || a.i - b.i);
  return scored.findIndex((x) => x.h.path === trial.target) + 1;
}

export type RankerResult = { ranker: string; weight: number; n: number; mrr: number; hit1: number; hit3: number; better: number; worse: number };

/**
 * MRR, hit@1, hit@3 per ranker and weight, and how many trials moved the opened concept up or down against baseline.
 * size: a concept's bytes, undefined when it is gone; a gone one counts as an ordinary note, neither short nor long.
 */
export function evaluate(raw: unknown[], size: (path: string) => number | undefined, weights = [0.5, 1, 2]): { searches: number; unopened: number; empty: number; trials: number; results: RankerResult[] } {
  const t = trials(parseRows(raw));
  const sizes = new Map<string, number>();
  const sizeOf = (path: string): number => {
    const known = sizes.get(path) ?? size(path) ?? 4000;
    sizes.set(path, known);
    return known;
  };
  const base = t.trials.map((tr) => rankOf(tr, RANKERS[0]!, sizeOf, 0));
  const results: RankerResult[] = [];
  for (const ranker of RANKERS) {
    for (const weight of ranker.name === "baseline" ? [0] : weights) {
      const ranks = t.trials.map((tr) => rankOf(tr, ranker, sizeOf, weight));
      const n = ranks.length;
      const avg = (f: (r: number) => number) => (n === 0 ? 0 : Math.round((ranks.reduce((s, r) => s + f(r), 0) / n) * 1000) / 1000);
      results.push({ ranker: ranker.name, weight, n, mrr: avg((r) => 1 / r), hit1: avg((r) => (r === 1 ? 1 : 0)), hit3: avg((r) => (r <= 3 ? 1 : 0)), better: ranks.filter((r, i) => r < base[i]!).length, worse: ranks.filter((r, i) => r > base[i]!).length });
    }
  }
  return { searches: t.searches, unopened: t.unopened, empty: t.empty, trials: t.trials.length, results };
}
