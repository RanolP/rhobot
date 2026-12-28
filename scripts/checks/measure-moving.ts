// Checks: a video's motion measured against one whose right answer is known (pictures: measure.ts; voices: measure-voice.ts). Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { imageMeasure, voiceMeasure } from "../../src/media/measure.ts";
import { ffBinary } from "../../src/media/ff.ts";
import { finish, tmp } from "../check-light.ts";

let passed = false;
const near = (got: unknown, want: number, within: number, what: string) => assert.ok(typeof got === "number" && Math.abs(got - want) <= within, `${what}: ${String(got)}, expected ${want}±${within}`);
type Row = Record<string, number & string>;

try {
  // A square crossing a video, 100 px a second.
  const film = join(tmp, "film.mp4");
  execFileSync(ffBinary("ffmpeg")!, ["-loglevel", "error", "-f", "lavfi", "-i", "color=white:size=400x200:rate=25:duration=2", "-f", "lavfi", "-i", "color=red:size=40x40:rate=25:duration=2", "-filter_complex", "[0][1]overlay=x=100*t:y=80", "-pix_fmt", "yuv420p", film]);
  const [frames] = await Promise.all([
    imageMeasure({ source: film, op: "motion", at: 0, to: 2 }).then((r) => r.result["frames"] as Row[]),
    assert.rejects(imageMeasure({ source: film, op: "colors", at: 9 }), /2s long|2\.0\ds long/),
    assert.rejects(voiceMeasure({ source: film }), /no sound track/),
  ]);
  const last = frames.filter((f) => f["x"] !== undefined).at(-1)!;
  near(last["x"]! + last["width"]!, 100 * last["at"]! + 40, 8, "right edge of the moving square");
  near(last["y"], 80, 2, "its top");
  passed = true;
} finally {
  await finish(passed);
}
