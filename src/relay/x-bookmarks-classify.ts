import { readBookmarks } from "./x-bookmarks-import.ts";

/**
 * Sorts the local bookmark copy with Fireworks' Rune, a decision model: it reads one post and returns a calibrated
 * probability per question, so unsure rows can be told apart from sure ones and no post text has to pass through the agent's
 * context to be sorted (docs.fireworks.ai/api-reference/post-systemone). The lanes and flags come from the caller, which reads
 * them from the user's criteria note: a changed criterion needs no code change. Only the public post (author, text) is sent.
 */
export const RUNE_MODEL = "accounts/fireworks/models/rune";
const RUNE_URL = "https://api.fireworks.ai/inference/v1/systemone";
const PARALLEL = 8;
const TRIES = 3;

export type ClassifyRequest = { offset?: number; limit?: number; lanes: Record<string, string>; flags?: Record<string, string> };
export type ClassifiedRow = { i: number; id: string; author?: string; lane: string; p: number; flags?: Record<string, number>; text: string };
export type ClassifyDeps = { key: () => string | undefined; fetch?: typeof fetch; sleep?: (ms: number) => Promise<void> };

type Answers = Record<string, { choice?: string; probabilities?: Record<string, number>; noul?: number }>;

/** An answer that would be the same for every row (bad key, no credit, no access, bad request): the whole call stops on it. */
class Refused extends Error {}

const round = (n: number) => Math.round(n * 100) / 100;

async function ask(state: unknown, questions: unknown, key: string, deps: ClassifyDeps): Promise<{ answers: Answers; tokens: number }> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 1; ; attempt++) {
    const res = await (deps.fetch ?? fetch)(RUNE_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: RUNE_MODEL, state, questions }),
      signal: AbortSignal.timeout(30_000),
    });
    if (res.ok) {
      const data = (await res.json()) as { answers?: Answers; usage?: { input_tokens?: number } };
      if (data.answers === undefined) throw new Error("Rune answered without answers");
      return { answers: data.answers, tokens: data.usage?.input_tokens ?? 0 };
    }
    const detail = `Fireworks Rune ${res.status}: ${(await res.text()).slice(0, 300)}`;
    if (![429, 502, 503].includes(res.status)) throw res.status < 500 ? new Refused(detail) : new Error(detail);
    if (attempt >= TRIES) throw new Error(detail);
    const after = Number(res.headers.get("retry-after"));
    await sleep(Math.min(20_000, after > 0 ? after * 1000 : 1000 * 2 ** attempt));
  }
}

/** Rows [offset, offset + limit) of the copy, those already off X skipped. next: the offset to continue from (absent at the end). */
export async function classifyBookmarks(file: string, request: ClassifyRequest, deps: ClassifyDeps): Promise<{ total: number; next?: number; rows: ClassifiedRow[]; failed: { id: string; error: string }[]; inputTokens: number }> {
  const key = deps.key()?.trim();
  if (!key) throw new Error("no Fireworks key is stored (secret fireworks-api-key): store one with secret_request");
  if (Object.keys(request.lanes).length < 2) throw new Error("lanes needs at least two entries {name: what belongs there}");
  const all = readBookmarks(file);
  const offset = Math.max(0, request.offset ?? 0);
  const end = Math.min(all.length, offset + Math.max(1, Math.min(200, request.limit ?? 100)));
  const flags = Object.entries(request.flags ?? {});
  const questions = {
    lane: { type: "choice", instructions: "Which group does this bookmarked X post belong to? Judge by what the post is about.", criteria: request.lanes },
    ...Object.fromEntries(flags.map(([name, instructions]) => [`flag_${name}`, { type: "noul", instructions }])),
  };
  const todo = all.slice(offset, end).map((b, n) => ({ b, i: offset + n })).filter(({ b }) => b.removedAt === undefined);
  const rows: ClassifiedRow[] = [];
  const failed: { id: string; error: string }[] = [];
  let inputTokens = 0;
  let at = 0;
  let refused: Refused | undefined;
  const worker = async () => {
    while (at < todo.length && refused === undefined) {
      const { b, i } = todo[at++]!;
      try {
        const { answers, tokens } = await ask({ author: b.author ?? "", text: b.text ?? "" }, questions, key, deps);
        inputTokens += tokens;
        const lane = answers["lane"]?.choice;
        if (lane === undefined) throw new Error("Rune gave no lane");
        rows.push({
          i, id: b.id, ...(b.author === undefined ? {} : { author: b.author }), lane, p: round(answers["lane"]?.probabilities?.[lane] ?? 0),
          ...(flags.length === 0 ? {} : { flags: Object.fromEntries(flags.map(([name]) => [name, round(answers[`flag_${name}`]?.noul ?? 0)])) }),
          text: (b.text ?? "").replace(/\s+/g, " ").trim().slice(0, 60),
        });
      } catch (error) {
        if (error instanceof Refused) refused = error;
        else failed.push({ id: b.id, error: error instanceof Error ? error.message : String(error) });
      }
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  if (refused !== undefined) throw refused;
  rows.sort((a, b) => a.i - b.i);
  return { total: all.length, ...(end < all.length ? { next: end } : {}), rows, failed, inputTokens };
}
