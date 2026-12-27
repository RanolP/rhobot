// Checks: a video read as moments (real ffmpeg) or by the Gemini app. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { finish } from "../check-light.ts";

let passed = false;
try {
    {
      const { execFileSync } = await import("node:child_process");
      const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const { join } = await import("node:path");
      const { ffBinary } = await import("../../src/media/video.ts");
      const { readWeb } = await import("../../src/web/read.ts");
      const dir = mkdtempSync(join(tmpdir(), "check-frames-"));
      try {
        const file = join(dir, "v.mp4");
        execFileSync(ffBinary("ffmpeg")!, ["-loglevel", "error", "-f", "lavfi", "-i", "testsrc=duration=3:size=320x240:rate=10", "-pix_fmt", "yuv420p", file]);
        const fetch = async () => ({ kind: "video" as const, bytes: new Uint8Array(readFileSync(file)), mimeType: "video/mp4" });
        for (const at of [undefined, 2]) {
          const got = await readWeb({ url: "https://a.example/v.mp4", ...(at === undefined ? {} : { at }) }, { fetch });
          assert.ok(typeof got !== "string" && got.mimeType === "image/jpeg" && got.data.startsWith("/9j/"));
          assert.match(got.note ?? "", at === undefined ? /^\[video, 3s: 9 moments/ : /the moment at 2s/);
        }
        await assert.rejects(readWeb({ url: "https://a.example/v.mp4", at: 9 }, { fetch }), /3s long/);
        // A question goes to the Gemini app with the file attached; when the app fails, the moments come and say it was not answered.
        const { videoRead } = await import("../../src/research/youtube.ts");
        let sent = "";
        const app = (async (_u: string, init: RequestInit) => { sent = String(init.body); return Response.json({ choices: [{ message: { content: "막대 그래프" } }] }); }) as unknown as typeof globalThis.fetch;
        const asked = { url: "https://a.example/v.mp4", question: "뭐가 나와?" };
        assert.match(String(await readWeb(asked, { fetch, video: (b, m, q) => videoRead(app, b, `${m}; x=1`, q) })), /watched by the Gemini app[\s\S]*막대 그래프/);
        assert.match(sent, /뭐가 나와\?.*"type":"video_url","video_url":\{"url":"data:video\/mp4;base64,/);
        const fell = await readWeb(asked, { fetch, video: (_b, m, q) => videoRead(app, new Uint8Array(21 * 1024 * 1024), m, q) });
        assert.ok(typeof fell !== "string" && /^\[NOT WATCHED by the Gemini app \(the video is 21 MB/.test(fell.note ?? ""));
        // An app that never got the file says so with the marker it was given: that is not an answer.
        const blind = (async (_u: string, init: RequestInit) => Response.json({ choices: [{ message: { content: /reply with only (\w+)/.exec(String(init.body))?.[1] ?? "영상을 볼 수 없습니다" } }] })) as unknown as typeof globalThis.fetch;
        const unseen = await readWeb(asked, { fetch, video: (b, m, q) => videoRead(blind, b, m, q) });
        assert.ok(typeof unseen !== "string" && /^\[NOT WATCHED by the Gemini app \(the app got the question but not the video/.test(unseen.note ?? ""));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  passed = true;
} finally {
  await finish(passed);
}
