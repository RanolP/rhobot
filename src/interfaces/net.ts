/** Waits before each retry of a request that failed at the network level. */
const RETRY_DELAYS_MS = [500, 2000, 5000];
/** The longest a messenger API call may take, retries included. */
export const CALL_TIMEOUT_MS = 60_000;
/** The same for a file upload or download, which may carry tens of megabytes. */
export const FILE_TIMEOUT_MS = 300_000;

/**
 * A fetch that always ends, for the messengers. The orchestrator delivers one event at a time, so a send that stalls without
 * closing holds every later event, and a dropped connection ("fetch failed") loses the message; signal bounds the whole call
 * (the body's read too) and network errors are retried. A connection lost after the server took the request sends it twice:
 * a repeated message is the lesser harm next to a lost one.
 */
export async function steadyFetch(url: string, init: RequestInit, signal: AbortSignal = AbortSignal.timeout(CALL_TIMEOUT_MS), doFetch: typeof globalThis.fetch = fetch): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await doFetch(url, { ...init, signal });
    } catch (error) {
      const delay = RETRY_DELAYS_MS[attempt];
      if (signal.aborted || delay === undefined || !(error instanceof TypeError)) throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}
