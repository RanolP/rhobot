/**
 * A bench for the deploy reviewer (supervisor/tier.ts): the same review prompt, on a commit's diff with an optional seeded
 * defect (text edits to the diff), judged by Opus (subscription) or an OpenAI model (the credit key), in the no-tools,
 * one-turn setting so both vendors see exactly the same input. Read-only: nothing is committed, deployed or sent but the prompt.
 */
import { execFile } from "node:child_process";
import { statsOf } from "../observers/usage-ledger.ts";
import { parseReview, reviewPrompt, type ReviewVerdict } from "../supervisor/tier.ts";
import { sdkEnv } from "../threads/sdk-env.ts";

/** Keychain name of the OpenAI key on the org that holds the promotional credit; kept apart from the transcription key. */
export const OPENAI_CREDIT_SECRET = "openai-credit-api-key";
/** Keychain name of the key Sign in with ChatGPT yields (openai-signin.ts); kept apart so it never overwrites a pasted credit key. Used only when no credit key is stored. */
export const OPENAI_SIGNIN_SECRET = "openai-chatgpt-signin-key";
const OPENAI ="https://api.openai.com/v1";

export type BenchItem = { sha: string; edits?: { find: string; replace: string }[]; label?: string };
export type BenchResult = { label: string; sha: string; seeded: boolean; verdict?: ReviewVerdict; error?: string; usd?: number; tokens?: { input: number; output: number }; /** The models that really ran: a safeguard may hand a request to an older one. */ models?: string[]; ms: number };
export type BenchEffort = "low" | "medium" | "high" | "xhigh";
type Answer = { text: string; usd?: number; tokens?: { input: number; output: number }; models?: string[] };

export interface BenchDeps {
  worktree: string;
  claudeToken: () => Promise<string | undefined>;
  openaiKey: () => Promise<string | undefined>;
  fetch?: typeof fetch;
}

export function git(worktree: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", ["--no-pager", "-C", worktree, ...args], { maxBuffer: 2_000_000, timeout: 15_000 }, (err, stdout, stderr) => (err ? reject(new Error(`git ${args[0]}: ${String(stderr || err.message).slice(0, 300)}`)) : resolve(stdout)));
  });
}

/** The prompt the reviewer would get for this commit alone, with the seeded edits applied to the diff text; an edit that matches nothing is an error, not a silent no-op. */
export async function benchPrompt(worktree: string, item: BenchItem): Promise<string> {
  if (!/^[0-9a-f]{7,40}$/.test(item.sha)) throw new Error(`not a commit sha: ${item.sha}`);
  const messages = await git(worktree, ["log", "--format=%s", "-n", "1", item.sha]);
  let diff = await git(worktree, ["diff", "--no-renames", "-U5", `${item.sha}^`, item.sha]);
  for (const e of item.edits ?? []) {
    if (!diff.includes(e.find)) throw new Error(`seeded edit not found in the diff of ${item.sha}: ${e.find.slice(0, 80)}`);
    diff = diff.replace(e.find, () => e.replace);
  }
  return reviewPrompt(messages.trim(), diff);
}

/** One turn with no tools, on the subscription. */
export async function claudeOnce(token: string, model: string, prompt: string, effort: BenchEffort | undefined, systemPrompt?: string): Promise<Answer> {
  let text = "";
  let usd: number | undefined;
  let tokens: { input: number; output: number } | undefined;
  let models: string[] = [];
  const { query } = await import("@anthropic-ai/claude-agent-sdk");
  for await (const message of query({ prompt, options: { model, tools: [], maxTurns: 1, settingSources: [], persistSession: false, env: sdkEnv(token), ...(systemPrompt === undefined ? {} : { systemPrompt }), ...(effort === undefined ? {} : { effort }) } })) {
    if (message.type !== "result") continue;
    const stats = statsOf(message);
    if (stats !== undefined) {
      usd = stats.costUsd;
      models = Object.keys(stats.models);
      const all = Object.values(stats.models);
      tokens = { input: all.reduce((s, m) => s + m.input + m.cacheRead + m.cacheCreation, 0), output: all.reduce((s, m) => s + m.output, 0) };
    }
    if ("result" in message && typeof message.result === "string") text = message.result;
  }
  return { text, models, ...(usd === undefined ? {} : { usd }), ...(tokens === undefined ? {} : { tokens }) };
}

/** The text of a Responses API answer: the output_text parts of its message items. */
export function responsesText(body: unknown): string {
  const output = (body as { output?: unknown }).output;
  if (!Array.isArray(output)) return "";
  return output
    .flatMap((item) => (item && typeof item === "object" && (item as { type?: unknown }).type === "message" && Array.isArray((item as { content?: unknown }).content) ? ((item as { content: unknown[] }).content) : []))
    .map((part) => (part && typeof part === "object" && (part as { type?: unknown }).type === "output_text" && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : ""))
    .join("");
}

async function openaiReview(key: string, model: string, prompt: string, effort: string | undefined, doFetch: typeof fetch): Promise<{ text: string; tokens?: { input: number; output: number } }> {
  const res = await doFetch(`${OPENAI}/responses`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ model, input: prompt, store: false, ...(effort === undefined ? {} : { reasoning: { effort } }) }),
    signal: AbortSignal.timeout(600_000),
  });
  const raw = await res.text();
  if (!res.ok) throw new Error(`OpenAI ${res.status}: ${raw.slice(0, 500)}`);
  const body = JSON.parse(raw) as { usage?: { input_tokens?: number; output_tokens?: number } };
  const u = body.usage;
  return { text: responsesText(body), ...(u ? { tokens: { input: u.input_tokens ?? 0, output: u.output_tokens ?? 0 } } : {}) };
}

/** Model ids the credit key can call (GET /v1/models), to pick one instead of guessing. */
export async function openaiModels(deps: Pick<BenchDeps, "openaiKey" | "fetch">): Promise<string[]> {
  const key = (await deps.openaiKey())?.trim();
  if (!key) throw new Error(`OpenAI credit key is not stored: ask for it with secret_request name "${OPENAI_CREDIT_SECRET}"`);
  const res = await (deps.fetch ?? fetch)(`${OPENAI}/models`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(30_000) });
  const raw = await res.text();
  if (!res.ok) throw new Error(`OpenAI ${res.status}: ${raw.slice(0, 500)}`);
  const data = (JSON.parse(raw) as { data?: { id?: string }[] }).data ?? [];
  return data.map((m) => m.id ?? "").filter(Boolean).sort();
}

/** Reviews each item with one reviewer, a few at a time; one item's failure is its result, not the batch's. */
export async function reviewBench(deps: BenchDeps, args: { reviewer: string; items: BenchItem[]; effort?: BenchEffort; concurrency?: number }): Promise<{ reviewer: string; results: BenchResult[] }> {
  const [vendor, model] = args.reviewer.includes(":") ? (args.reviewer.split(/:(.*)/s) as [string, string]) : ["claude", args.reviewer];
  if (vendor !== "claude" && vendor !== "openai") throw new Error(`reviewer must be claude:<model> or openai:<model>, got ${args.reviewer}`);
  const secret = vendor === "claude" ? (await deps.claudeToken())?.trim() : (await deps.openaiKey())?.trim();
  if (!secret) throw new Error(vendor === "openai" ? `OpenAI credit key is not stored: ask for it with secret_request name "${OPENAI_CREDIT_SECRET}"` : "Claude token is not stored");
  const results: BenchResult[] = new Array(args.items.length);
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < args.items.length; i = next++) {
      const item = args.items[i]!;
      const started = Date.now();
      const base = { label: item.label ?? `${item.sha.slice(0, 7)}${item.edits?.length ? "+seed" : ""}`, sha: item.sha, seeded: (item.edits?.length ?? 0) > 0 };
      try {
        const prompt = await benchPrompt(deps.worktree, item);
        const out: Answer = vendor === "claude" ? await claudeOnce(secret, model, prompt, args.effort) : await openaiReview(secret, model, prompt, args.effort, deps.fetch ?? fetch);
        results[i] = { ...base, verdict: parseReview(out.text), ...(out.usd === undefined ? {} : { usd: out.usd }), ...(out.tokens ? { tokens: out.tokens } : {}), ...(out.models ? { models: out.models } : {}), ms: Date.now() - started };
      } catch (error) {
        results[i] = { ...base, error: error instanceof Error ? error.message.slice(0, 300) : String(error), ms: Date.now() - started };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(args.concurrency ?? 3, 6)) }, worker));
  return { reviewer: args.reviewer, results };
}
