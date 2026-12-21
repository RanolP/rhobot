// The scrum as actually submitted to LAS, for the panel's last-scrum pane: the user may write or edit it in LAS
// directly, so the local board's render is only the fallback.

type Call = (name: string, args: Record<string, unknown>) => Promise<unknown>;

/** LAS get_daily_scrum's answer → the body without its "<name>님 데일리 스크럼 (date)" header; undefined for none. */
export function parseSubmitted(result: unknown): string | undefined {
  const r = result as { content?: { type: string; text?: string }[]; isError?: boolean } | undefined;
  if (!r || r.isError) return undefined;
  const text = (r.content ?? []).map((c) => c.text ?? "").join("\n").trim();
  if (!text || text.includes("작성된 스크럼 없음")) return undefined;
  const body = text.split("\n").slice(1).join("\n").trim();
  return body || undefined;
}

/**
 * The page reads the board again on every keypress (the stream's stamp), so a day's answer is kept for ttlMs and a
 * read in flight is shared; a slow or failing LAS falls back (undefined) after timeoutMs instead of holding the page.
 */
export function submittedReader(call: Call, options: { ttlMs?: number; timeoutMs?: number; now?: () => number; log?: (m: string) => void } = {}): (date: string) => Promise<string | undefined> {
  const ttl = options.ttlMs ?? 5 * 60_000;
  const timeout = options.timeoutMs ?? 3_000;
  const now = options.now ?? Date.now;
  const cache = new Map<string, { at: number; value: Promise<string | undefined> }>();
  return (date) => {
    const hit = cache.get(date);
    if (hit && now() - hit.at < ttl) return hit.value;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = call("las__get_daily_scrum", { date }).then(parseSubmitted);
    const limit = new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), timeout)));
    const value = Promise.race([read, limit])
      .catch((error: unknown) => {
        options.log?.(`scrum: LAS read failed: ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
      })
      .finally(() => clearTimeout(timer));
    // A failed or timed-out read is not kept, so the next look tries again.
    void value.then((v) => v === undefined && cache.get(date)?.value === value && cache.delete(date));
    cache.set(date, { at: now(), value });
    return value;
  };
}
