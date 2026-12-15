/**
 * Tinker (Thinking Machines) sampling through its OpenAI-compatible endpoint, pinned to the free Inkling 2 Mini tier
 * so a call never spends the prepaid balance (the free tier only needs the balance to be positive).
 * Docs: https://tinker-docs.thinkingmachines.ai/inference/openai/overview/
 */
export const TINKER_KEY_SECRET = "tinker-api-key";
export const TINKER_FREE_MODEL = "thinkingmachines/Inkling-2-Mini:peft:65536:free";
const BASE = "https://tinker.thinkingmachines.dev/services/tinker-prod/oai/api/v1";

export interface TinkerMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface TinkerDeps {
  key: () => Promise<string | undefined>;
  fetch?: typeof fetch;
}

/** One chat completion on the free model (or a tinker:// checkpoint trained on it). The key is never returned or logged. */
export async function tinkerChat(
  deps: TinkerDeps,
  args: { messages: TinkerMessage[]; max_tokens?: number; temperature?: number; checkpoint?: string },
): Promise<{ model: string; content: string; finish_reason?: string; usage?: unknown; ms: number }> {
  const key = (await deps.key())?.trim();
  if (!key) throw new Error(`Tinker API key is not stored: ask for it with secret_request name "${TINKER_KEY_SECRET}"`);
  if (args.checkpoint !== undefined && !args.checkpoint.startsWith("tinker://")) throw new Error("checkpoint must be a tinker:// path");
  const model = args.checkpoint ?? TINKER_FREE_MODEL;
  const started = Date.now();
  const res = await (deps.fetch ?? fetch)(`${BASE}/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ model, messages: args.messages, max_tokens: args.max_tokens ?? 512, ...(args.temperature === undefined ? {} : { temperature: args.temperature }) }),
    signal: AbortSignal.timeout(120_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Tinker ${res.status}: ${text.slice(0, 800)}`);
  const body = JSON.parse(text) as { choices?: { message?: { content?: string }; finish_reason?: string }[]; usage?: unknown };
  const choice = body.choices?.[0];
  return { model, content: choice?.message?.content ?? "", ...(choice?.finish_reason ? { finish_reason: choice.finish_reason } : {}), ...(body.usage === undefined ? {} : { usage: body.usage }), ms: Date.now() - started };
}
