/** A call younger than this usually ends by itself within the drain; an older one may run for minutes. */
const LONG_CALL_MS = 3_000;
/** How long to look for a moment without any long call once the ones that ran at the start are over: work never stops for long. */
const LULL_MS = 30_000;

/**
 * Waits, while everything goes on serving, until stopping would not have to wait for a long tool call: first for the calls
 * already running when asked, then a little for a lull. callSince: when the oldest call in flight began, undefined when none.
 */
export async function untilCalm(callSince: () => number | undefined, withinMs: number, o: { now?: () => number; sleep?: (ms: number) => Promise<void> } = {}): Promise<void> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const asked = now();
  const deadline = asked + withinMs;
  let lullUntil: number | undefined;
  while (now() < deadline) {
    const since = callSince();
    if (since === undefined || now() - since < LONG_CALL_MS) return;
    if (since > asked) {
      lullUntil ??= now() + LULL_MS;
      if (now() >= lullUntil) return;
    }
    await sleep(200);
  }
}
