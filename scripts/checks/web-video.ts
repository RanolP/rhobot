// Checks: a video read as moments (real ffmpeg) or by the Gemini app. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ffBinary } from "../../src/media/ff.ts";
import { videoRead } from "../../src/research/youtube.ts";
import { readWeb } from "../../src/web/read.ts";
import { finish, tmp, together } from "../check-light.ts";

const url = "https://a.example/v.mp4";
const asked = { url, question: "뭐가 나와?" };
/** The Gemini app, answering this to what it is sent. */
const app = (answer: (sent: string) => string) => (async (_url: string, init: RequestInit) => Response.json({ choices: [{ message: { content: answer(String(init.body)) } }] })) as unknown as typeof globalThis.fetch;

let passed = false;
try {
  const file = join(tmp, "v.mp4");
  execFileSync(ffBinary("ffmpeg")!, ["-loglevel", "error", "-f", "lavfi", "-i", "testsrc=duration=3:size=320x240:rate=10", "-pix_fmt", "yuv420p", "-preset", "ultrafast", file]);
  const bytes = new Uint8Array(readFileSync(file));
  const fetch = async () => ({ kind: "video" as const, bytes, mimeType: "video/mp4" });
  await together(
    ...[undefined, 2].map((at) => async () => {
      const got = await readWeb({ url, ...(at === undefined ? {} : { at }) }, { fetch });
      assert.ok(typeof got !== "string" && got.mimeType === "image/jpeg" && got.data.startsWith("/9j/"));
      assert.match(got.note ?? "", at === undefined ? /^\[video, 3s: 9 moments/ : /the moment at 2s/);
    }),
    async () => assert.rejects(readWeb({ url, at: 9 }, { fetch }), /3s long/),
    // A question goes to the Gemini app with the file attached; when the app fails, the moments come and say it was not answered.
    async () => {
      let sent = "";
      const answers = app((body) => ((sent = body), "막대 그래프"));
      assert.match(String(await readWeb(asked, { fetch, video: (b, m, q) => videoRead(answers, b, `${m}; x=1`, q) })), /watched by the Gemini app[\s\S]*막대 그래프/);
      assert.match(sent, /뭐가 나와\?.*"type":"video_url","video_url":\{"url":"data:video\/mp4;base64,/);
    },
    async () => {
      const fell = await readWeb(asked, { fetch, video: (_b, m, q) => videoRead(app(() => "막대 그래프"), new Uint8Array(21 * 1024 * 1024), m, q) });
      assert.ok(typeof fell !== "string" && /^\[NOT WATCHED by the Gemini app \(the video is 21 MB/.test(fell.note ?? ""));
    },
    // An app that never got the file says so with the marker it was given: that is not an answer.
    async () => {
      const blind = app((body) => /reply with only (\w+)/.exec(body)?.[1] ?? "영상을 볼 수 없습니다");
      const unseen = await readWeb(asked, { fetch, video: (b, m, q) => videoRead(blind, b, m, q) });
      assert.ok(typeof unseen !== "string" && /^\[NOT WATCHED by the Gemini app \(the app got the question but not the video/.test(unseen.note ?? ""));
    },
  );
  passed = true;
} finally {
  await finish(passed);
}
