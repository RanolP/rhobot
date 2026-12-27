// Checks: the voice is taken out of its accompaniment. The real model takes some 25 seconds, so it runs only when what separates is not what
// scripts/vocals-proof.json says it last ran on; then this fails, and says what to write there once the model has passed. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  const text = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  // The packages and weights are named in these at fixed versions. The check itself counts too: a stricter one has not been passed yet.
  const now = createHash("sha256").update(["../../src/media/measure-vocals.py", "../../src/media/vocals.ts", "../../src/media/uv.ts", "./vocals.ts"].map(text).join("\0")).digest("hex");
  const proof = JSON.parse(text("../vocals-proof.json")) as { separates: string };
  if (proof.separates !== now) {
    const { out, before } = await separated();
    assert.ok(out > 0.95 && before < 0.8, `alike the voice alone: ${out} taken out, ${before} in the mix`);
    assert.fail(`What separates the voice has changed. The real model was run on it and passed (alike the voice alone: ${out.toFixed(3)} taken out, ${before.toFixed(3)} in the mix). Write this into scripts/vocals-proof.json: ${JSON.stringify({ separates: now, taken_out: Number(out.toFixed(3)), in_the_mix: Number(before.toFixed(3)) })}`);
  }
  passed = true;
} finally {
  await finish(passed);
}

/** How much of a sound is the voice alone, from 0 to 1: in what the model takes out of a mix, and in the mix. */
async function separated(): Promise<{ out: number; before: number }> {
  const [{ ffBinary }, { vocalOf }] = await Promise.all([import("../../src/media/video.ts"), import("../../src/media/vocals.ts")]);
  const [spoken, alone, mixed] = ["say.aiff", "alone.wav", "mix.wav"].map((n) => join(tmp, n)) as [string, string, string];
  execFileSync("/usr/bin/say", ["-o", spoken, "The quick brown fox jumps over the lazy dog, and then it sings a little song."]);
  const ff = (args: string[]) => execFileSync(ffBinary("ffmpeg")!, ["-loglevel", "error", ...args]);
  ff(["-i", spoken, "-t", "4", "-ac", "2", "-ar", "44100", alone]);
  const chord = "0.15*(sin(2*PI*110*t)+sin(2*PI*220*t)+sin(2*PI*330*t)+sin(2*PI*440*t)+0.5*sin(2*PI*550*t))*exp(-2*mod(t,0.5))";
  ff(["-i", alone, "-f", "lavfi", "-i", `aevalsrc='${chord}':s=44100`, "-filter_complex", "[0][1]amix=inputs=2:duration=first:normalize=0", "-ac", "2", mixed]);
  const said = await vocalOf(tmp);
  assert.ok(existsSync(String(said["path"])));

  /** One side of a 16-bit WAV. */
  const samples = (file: string): Int16Array => {
    const b = readFileSync(file);
    const [sides, at] = [b.readUInt16LE(22), b.indexOf("data") + 8];
    return Int16Array.from({ length: Math.floor((b.length - at) / 2 / sides) }, (_, i) => b.readInt16LE(at + i * 2 * sides));
  };
  const voice = samples(alone);
  const alike = (other: Int16Array): number => {
    let [xy, xx, yy] = [0, 0, 0];
    for (let i = 0; i < Math.min(voice.length, other.length); i++) [xy, xx, yy] = [xy + voice[i]! * other[i]!, xx + voice[i]! ** 2, yy + other[i]! ** 2];
    return xy / Math.sqrt(xx * yy || 1);
  };
  return { out: alike(samples(join(tmp, "a.wav"))), before: alike(samples(mixed)) };
}
