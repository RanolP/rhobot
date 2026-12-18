/**
 * The photos and videos of one X post, for the bookmark inbox's reading pane: the local copy keeps only the text, where an
 * attached picture or clip is just a t.co link. Read from the public FxTwitter API (no X login); the post a bookmark quotes
 * comes along, since its media is often the point. Cached per id for the process (media of a post does not change).
 */
export type XMedia = { type: "photo" | "video" | "gif"; url: string; thumb?: string; width?: number; height?: number };
export type XMediaResult = { media: XMedia[]; quote?: { author?: string; text?: string; media: XMedia[] } };

type FxMedia = { type?: string; url?: string; thumbnail_url?: string; width?: number; height?: number };
type FxTweet = { text?: string; author?: { screen_name?: string }; media?: { all?: FxMedia[] }; quote?: FxTweet };

const cache = new Map<string, XMediaResult>();

function mediaOf(tweet: FxTweet | undefined): XMedia[] {
  const out: XMedia[] = [];
  for (const m of tweet?.media?.all ?? []) {
    const type = m.type === "photo" || m.type === "video" || m.type === "gif" ? m.type : undefined;
    if (type === undefined || typeof m.url !== "string" || !/^https:\/\/(pbs|video)\.twimg\.com\//.test(m.url)) continue;
    out.push({ type, url: m.url, ...(m.thumbnail_url ? { thumb: m.thumbnail_url } : {}), ...(m.width ? { width: m.width } : {}), ...(m.height ? { height: m.height } : {}) });
  }
  return out;
}

/** Parses an FxTwitter /status response body (exported for the check). */
export function parseFxMedia(body: unknown): XMediaResult {
  const tweet = (body as { tweet?: FxTweet } | undefined)?.tweet;
  const media = mediaOf(tweet);
  const q = tweet?.quote;
  const quoted = mediaOf(q);
  return { media, ...(q && quoted.length > 0 ? { quote: { author: q.author?.screen_name, text: q.text, media: quoted } } : {}) };
}

/** id must be a numeric post id; anything else (or a failed read) gives no media, so the pane simply shows the text. */
export async function xMedia(id: string, fetchImpl: typeof fetch = fetch): Promise<XMediaResult> {
  if (!/^\d{1,25}$/.test(id)) return { media: [] };
  const hit = cache.get(id);
  if (hit) return hit;
  try {
    const res = await fetchImpl(`https://api.fxtwitter.com/status/${id}`, { signal: AbortSignal.timeout(10_000), headers: { "user-agent": "rhobot-panel" } });
    if (!res.ok) return { media: [] };
    const result = parseFxMedia(await res.json());
    cache.set(id, result);
    return result;
  } catch {
    return { media: [] };
  }
}
