/**
 * Reading a public YouTube video through the Gemini app's built-in YouTube tool (opencode-gemini-app's native_youtube mode):
 * the app watches the video itself (picture and sound, not only captions), so a summary needs no transcript scraping.
 * A video file from elsewhere goes to the same app as an attachment. Both spend the user's Gemini app plan, not Claude's.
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
  return { url, answer: await ask(fetchFn, { native_youtube: true, messages: [{ role: "user", content: youtubePrompt(url, question) }] }, signal) };
}

/** The package's cap for one attachment (its MAX_IMAGE_BYTES, videos included). */
const MAX_VIDEO_BYTES = 20 * 1024 * 1024;

/** A video file handed to the app as an attachment: it watches and hears the file itself, as it does a YouTube video. */
export async function videoRead(fetchFn: typeof fetch | undefined, bytes: Uint8Array, mimeType: string, question: string, signal?: AbortSignal): Promise<string> {
  if (bytes.byteLength > MAX_VIDEO_BYTES) throw new Error(`the video is ${Math.ceil(bytes.byteLength / 1024 / 1024)} MB and the Gemini app takes up to 20 MB: give a smaller rendition of it`);
  const data = `data:${mimeType.split(";")[0]!.trim().toLowerCase()};base64,${Buffer.from(bytes).toString("base64")}`;
  // The app sometimes answers without having the file, at length and politely; the marker tells that apart from a real answer.
  const text = `${question}\n\nIf you cannot see or hear the attached video itself, reply with only ${UNSEEN}.`;
  const answer = await ask(fetchFn, { messages: [{ role: "user", content: [{ type: "text", text }, { type: "video_url", video_url: { url: data } }] }] }, signal);
  if (answer.includes(UNSEEN)) throw new Error("the app got the question but not the video");
  return answer;
}

const UNSEEN = "VIDEO_NOT_AVAILABLE";

async function ask(fetchFn: typeof fetch | undefined, request: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
  if (fetchFn === undefined) throw new Error("the Gemini App backend is logged out: sign in with Google in the control panel (Gemini App login)");
  const body = { model: "gemini-hydrogen", stream: false, ...request };
  const res = await fetchFn("https://gemini-app.local/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), ...(signal ? { signal } : {}) });
  const out = (await res.json()) as Completion;
  if (!res.ok) throw new Error(`Gemini app ${res.status}: ${[out.error?.code, out.error?.message].filter(Boolean).join(" ") || "request failed"}`);
  const answer = out.choices?.[0]?.message?.content ?? "";
  if (answer.trim() === "") throw new Error("Gemini app returned an empty answer for the video");
  return answer;
}
