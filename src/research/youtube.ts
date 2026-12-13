/**
 * Reading a public YouTube video through the Gemini app's built-in YouTube tool (opencode-gemini-app's native_youtube mode):
 * the app watches the video itself (picture and sound, not only captions), so a summary needs no transcript scraping.
 * It spends the user's Gemini app plan, not Claude's.
 */

const YOUTUBE = /^https?:\/\/(?:(?:www|m|music)\.)?(?:youtube\.com\/(?:watch\?|shorts\/|live\/)|youtu\.be\/)/i;

export const isYouTubeUrl = (url: string): boolean => YOUTUBE.test(url.trim());

/** The prompt the app gets: the url on its own line (the package looks for one) and what to answer. */
export function youtubePrompt(url: string, question?: string): string {
  const ask = question?.trim() || "이 영상을 한국어로 요약해 줘: 핵심 주장, 근거·예시, 결론을 타임스탬프와 함께. 영상에 없는 내용은 덧붙이지 마.";
  return `${url.trim()}\n\n${ask}`;
}

type Completion = { choices?: { message?: { content?: string | null } }[]; error?: { code?: string; message?: string } };

export async function youtubeRead(fetchFn: typeof fetch | undefined, url: string, question?: string, signal?: AbortSignal): Promise<{ url: string; answer: string }> {
  if (!isYouTubeUrl(url)) throw new Error(`not a public YouTube video url: ${url}`);
  if (fetchFn === undefined) throw new Error("the Gemini App backend is logged out: sign in with Google in the control panel (Gemini App login)");
  const body = { model: "gemini-hydrogen", stream: false, native_youtube: true, messages: [{ role: "user", content: youtubePrompt(url, question) }] };
  const res = await fetchFn("https://gemini-app.local/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), ...(signal ? { signal } : {}) });
  const out = (await res.json()) as Completion;
  if (!res.ok) throw new Error(`Gemini app ${res.status}: ${[out.error?.code, out.error?.message].filter(Boolean).join(" ") || "request failed"}`);
  const answer = out.choices?.[0]?.message?.content ?? "";
  if (answer.trim() === "") throw new Error("Gemini app returned an empty answer for the video");
  return { url, answer };
}
