import type { RateLimitInfo } from "./budget.ts";

/**
 * The plan's rate-limit windows read off the API itself: every Messages API answer to a subscription (OAuth) token carries
 * anthropic-ratelimit-unified-<window>-utilization (0-1) and -reset (epoch seconds) headers. The SDK passes them on only near
 * a limit (rate_limit_event) and its /usage poll needs a profile scope a setup-token lacks, so a one-token request reads them.
 */
const WINDOWS: Record<string, string> = { "5h": "five_hour", "7d": "seven_day", "7d_opus": "seven_day_opus", "7d_sonnet": "seven_day_sonnet" };

/** The windows in a response's headers; empty when it carries none. */
export function windowsOf(headers: Headers): RateLimitInfo[] {
  const out: RateLimitInfo[] = [];
  for (const [key, type] of Object.entries(WINDOWS)) {
    const utilization = Number(headers.get(`anthropic-ratelimit-unified-${key}-utilization`));
    if (headers.get(`anthropic-ratelimit-unified-${key}-utilization`) === null || !Number.isFinite(utilization)) continue;
    const reset = Number(headers.get(`anthropic-ratelimit-unified-${key}-reset`));
    const status = headers.get(`anthropic-ratelimit-unified-${key}-status`);
    out.push({ rateLimitType: type, utilization: Math.min(utilization, 1), ...(Number.isFinite(reset) && reset > 0 ? { resetsAt: reset } : {}), ...(status === null ? {} : { status }) });
  }
  return out;
}

/** One minimal request (1 output token, the smallest model); resolves with the windows or throws with the status and body head. */
export async function probeQuota(oauthToken: string, fetchImpl: typeof fetch = fetch): Promise<RateLimitInfo[]> {
  const response = await fetchImpl("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { authorization: `Bearer ${oauthToken}`, "anthropic-version": "2023-06-01", "anthropic-beta": "oauth-2025-04-20", "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-haiku-4-5", max_tokens: 1, system: "You are Claude Code, Anthropic's official CLI for Claude.", messages: [{ role: "user", content: "." }] }),
    signal: AbortSignal.timeout(20_000),
  });
  const windows = windowsOf(response.headers);
  const body = await response.text().catch(() => "");
  if (windows.length > 0) return windows;
  throw new Error(`no rate-limit headers (status ${response.status}): ${body.slice(0, 200)}`);
}
