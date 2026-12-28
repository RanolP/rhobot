// Checks: a video is cut for streaming, and its first moment made a picture. That the panel serves them: panel-hls.ts,
// panel-files.ts. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { firstLook } from "../../src/media/frames.ts";
import { makeStream, STREAM_FILE, streamHome, streamOf } from "../../src/media/hls.ts";
import { ffBinary } from "../../src/media/video.ts";
import { finish, tmp, together } from "../check-light.ts";

const film = (name: string, ...args: string[]) => {
  const path = join(tmp, name);
  execFileSync(ffBinary("ffmpeg")!, ["-loglevel", "error", "-f", "lavfi", "-i", ...args, "-pix_fmt", "yuv420p", "-preset", "ultrafast", "-y", path]);
  return path;
};

let passed = false;
try {
  await together(
    async () => {
      const long = film("long.mp4", "color=duration=5:size=960x540:rate=2", "-f", "lavfi", "-i", "anullsrc=duration=5", "-t", "5");
      assert.equal(await makeStream(long), undefined, "a small video is played as it is");
      // Regression caught: a video had one quality only, so a line slower than it stopped the picture again and again. Every quality begins its pieces at the same moments.
      const made = await makeStream(long, 0);
      assert.ok(made !== undefined, "no stream was made");
      assert.deepEqual([made, streamOf(long)], [streamHome(long), made]);
      const text = (name: string) => readFileSync(join(made, name), "utf8");
      assert.deepEqual([...text("master.m3u8").matchAll(/RESOLUTION=(\d+x\d+)/g)].map((m) => m[1]), ["960x540", "854x480"]);
      const pieces = (i: number) => [...text(`${i}.m3u8`).matchAll(/#EXTINF:([\d.]+)/g)].map((m) => Number(m[1]).toFixed(1));
      assert.deepEqual([pieces(0), pieces(1)], [["4.0", "1.0"], ["4.0", "1.0"]]);
      const files = readdirSync(made);
      assert.ok(files.includes("0_init.mp4") && files.includes("1_1.m4s"), files.join());
      assert.deepEqual(files.filter((name) => !STREAM_FILE.test(name)), [], "a file of the stream the panel would not serve");
      rmSync(made, { recursive: true });
    },
    async () => {
      // Shorter than the moment looked at first.
      assert.equal((await firstLook(film("short.mp4", "testsrc=duration=0.3:size=320x240:rate=10")))?.subarray(0, 2).toString("hex"), "ffd8");
    },
  );
  passed = true;
} finally {
  await finish(passed);
}
