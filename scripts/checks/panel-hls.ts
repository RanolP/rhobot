// Checks: a sent video is cut for streaming and served in pieces. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { makeStream } from "../../src/media/hls.ts";
import { ffBinary } from "../../src/media/video.ts";
import type { Event } from "../../src/orchestrator/event.ts";
import { finish, tmp } from "../check-light.ts";
import { get, openPanel } from "../check-panel.ts";

let passed = false;
try {
  const film = join(tmp, "film.mp4");
  execFileSync(ffBinary("ffmpeg")!, ["-loglevel", "error", "-f", "lavfi", "-i", "color=duration=5:size=960x540:rate=2", "-f", "lavfi", "-i", "anullsrc=duration=5", "-t", "5", "-pix_fmt", "yuv420p", "-preset", "ultrafast", "-y", film]);
  const log = [{ direction: "out" as const, event: { id: "v1", type: "file", source: "AgentThread", createdAt: new Date(0).toISOString(), payload: { path: film } } as unknown as Event }];
  const panel = await openPanel({ conversation: (id) => (id === "th" ? { open: true, log, ui: [] } : undefined) });
  const part = (name: string, cookie = true) => get(panel, `/api/threads/th/hls/v1/${name}`, cookie);
  assert.equal((await part("master.m3u8")).status, 404, "a small video is played as it is");
  // Regression caught: a video had one quality only, so a line slower than it stopped the picture again and again. Every quality begins its pieces at the same moments.
  const made = await makeStream(film, 0);
  assert.ok(made !== undefined, "no stream was made");
  const master = await part("master.m3u8");
  assert.deepEqual([master.status, master.headers.get("content-type")], [200, "application/vnd.apple.mpegurl"]);
  assert.deepEqual([...(await master.text()).matchAll(/RESOLUTION=(\d+x\d+)/g)].map((m) => m[1]), ["960x540", "854x480"]);
  const pieces = async (i: number) => [...(await (await part(`${i}.m3u8`)).text()).matchAll(/#EXTINF:([\d.]+)/g)].map((m) => Number(m[1]).toFixed(1));
  assert.deepEqual([await pieces(0), await pieces(1)], [["4.0", "1.0"], ["4.0", "1.0"]]);
  assert.deepEqual([(await part("0_init.mp4")).status, (await part("1_1.m4s")).status, (await part("1_9.m4s")).status, (await part("..%2Ffilm.mp4")).status, (await part("master.m3u8", false)).status], [200, 200, 404, 404, 401]);
  rmSync(made, { recursive: true });
  await panel.close();
  passed = true;
} finally {
  await finish(passed);
}
