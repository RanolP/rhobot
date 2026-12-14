import type { EventInput } from "../orchestrator/event.ts";

export const SOURCE = "TokenUsageObserver";

/** What AgentThread reports after each turn; a missing number means the backend did not provide it. */
export type UsageReport = { threadId: string; sessionId: string; usedTokens?: number; contextWindow?: number };

/**
 * External observer of context usage: it sits outside AgentThread and only submits an event; the orchestrator routes it like any other.
 * One event per backend session (a handoff starts a new session, which is observed again). Memory only: after a restart a session may be reported once more.
 */
export function createTokenUsageObserver(options: {
  threshold: number;
  submit: (source: string, input: EventInput) => void;
  log: (message: string) => void;
}) {
  const reported = new Set<string>();
  const latest = new Map<string, { ratio: number; sessionId: string }>();
  return {
    /** Share of the context window used after the thread's last observed turn. */
    usage: (threadId: string) => latest.get(threadId),
    report({ threadId, sessionId, usedTokens, contextWindow }: UsageReport): void {
      if (usedTokens === undefined || contextWindow === undefined || contextWindow <= 0) {
        options.log(`token-usage: thread ${threadId} session ${sessionId} not observed (usedTokens=${usedTokens}, contextWindow=${contextWindow})`);
        return;
      }
      const ratio = usedTokens / contextWindow;
      // The window a backend reports varies by model and plan (e.g. 200K vs 1M for the same alias); log it once per session so the threshold's absolute size can be checked.
      if (latest.get(threadId)?.sessionId !== sessionId) options.log(`token-usage: thread ${threadId} session ${sessionId} window ${contextWindow} used ${usedTokens}`);
      latest.set(threadId, { ratio, sessionId });
      if (ratio < options.threshold || reported.has(sessionId)) return;
      reported.add(sessionId);
      // Named by threadId, so the orchestrator delivers it to that thread without asking the router.
      options.submit(SOURCE, { type: "usage.threshold", threadId, payload: { threadId, sessionId, ratio } });
    },
  };
}
