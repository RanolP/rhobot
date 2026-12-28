// Checks: where a song's own video stands beside its backing, found by their sound. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { placeOf } from "../../src/media/karaoke-picture.ts";
import { ffBinary } from "../../src/media/ff.ts";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  // The sound is kept uncompressed, at the rate it is compared in: encoding it took longer than finding the place.
  const [clip, later] = [join(tmp, "clip.mov"), join(tmp, "later.wav")];
  execFileSync(ffBinary("ffmpeg")!, ["-loglevel", "error", "-f", "lavfi", "-i", "anoisesrc=d=40:a=0.3:seed=3:r=16000,volume='if(lt(mod(t\\,1.7)\\,0.1)+lt(mod(t*t/9\\,2.3)\\,0.2)\\,1\\,0.02)':eval=frame", "-filter_complex", "[0:a]asplit[a][b];[b]adelay=2500:all=1[c]", "-map", "[a]", clip, "-map", "[c]", later]);
  const place = await placeOf(clip, later);
  assert.ok(Math.abs(place.later - 2.5) < 0.03 && place.alike > 0.8 && place.next < 0.5, `the video's place: ${JSON.stringify(place)}`);

  passed = true;
} finally {
  await finish(passed);
}
