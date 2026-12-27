// Checks: image_measure and voice_measure against pictures and sounds whose right answer is known. Run alone: node scripts/checks/measure.ts.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { crc32, deflateSync } from "node:zlib";
import { formatOf, imageMeasure, voiceMeasure } from "../../src/media/measure.ts";
import { ffBinary } from "../../src/media/video.ts";
import { finish, together } from "../check-light.ts";

let passed = false;
const dir = mkdtempSync(join(tmpdir(), "check-measure-"));
const near = (got: unknown, want: number, within: number, what: string) => assert.ok(typeof got === "number" && Math.abs(got - want) <= within, `${what}: ${String(got)}, expected ${want}±${within}`);
/** A 400x200 white picture as an RGB PNG. */
const picture = (name: string, paint: (x: number, y: number) => [number, number, number] | undefined) => {
  const [w, h] = [400, 200];
  const px = Buffer.alloc(h * (1 + w * 3), 255); // each row after its filter byte
  for (let y = 0; y < h; y++) {
    const row = y * (1 + w * 3);
    px[row] = 0;
    for (let x = 0; x < w; x++) px.set(paint(x, y) ?? [255, 255, 255], row + 1 + x * 3);
  }
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const ends = Buffer.alloc(8);
    ends.writeUInt32BE(data.length, 0);
    ends.writeUInt32BE(crc32(body), 4);
    return Buffer.concat([ends.subarray(0, 4), body, ends.subarray(4)]);
  };
  const head = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 8, 2, 0, 0, 0]);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  const out = join(dir, `${name}.png`);
  writeFileSync(out, Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", head), chunk("IDAT", deflateSync(px, { level: 1 })), chunk("IEND", Buffer.alloc(0))]));
  return out;
};
/** A 16-bit mono WAV of a harmonic tone whose pitch is hz(t). */
const tone = (name: string, seconds: number, hz: (t: number) => number) => {
  const rate = 44100;
  const data = Buffer.alloc(seconds * rate * 2);
  for (let i = 0, phase = 0; i < seconds * rate; i++) {
    phase += (2 * Math.PI * hz(i / rate)) / rate;
    let v = 0;
    for (let k = 1; k <= 8; k++) v += Math.sin(k * phase) / k;
    data.writeInt16LE(Math.round(v * 8000), i * 2);
  }
  const head = Buffer.alloc(44);
  head.write("RIFF", 0, "latin1"); head.writeUInt32LE(36 + data.length, 4); head.write("WAVEfmt ", 8, "latin1"); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write("data", 36, "latin1"); head.writeUInt32LE(data.length, 40);
  const out = join(dir, `${name}.wav`);
  writeFileSync(out, Buffer.concat([head, data]));
  return out;
};
type Row = Record<string, number & string>;

try {
  assert.deepEqual([[0x89, 0x50, 0x4e, 0x47], [0xff, 0xd8, 0xff, 0xe0], [0xff, 0xf1, 0x50], [0xff, 0xfb, 0x90], [0x3c, 0x68, 0x74, 0x6d]].map((b) => formatOf(new Uint8Array(b))), ["image", "image", "aac", "mp3", undefined]);
  // A playlist that names other files is no format this opens.
  await assert.rejects(voiceMeasure({ source: (writeFileSync(join(dir, "x.wav"), "#EXTM3U\n/etc/passwd\n"), join(dir, "x.wav")) }), /Not a picture, video or sound/);
  await assert.rejects(imageMeasure({ source: "http://127.0.0.1:1/a.png", op: "colors" }), /local/);

  await together(boxesToThePixel, drawnLine, crossing, heldAndGlided);
  passed = true;
} finally {
  rmSync(dir, { recursive: true, force: true });
  await finish(passed);
}

/** Two filled boxes and an outlined cell. */
async function boxesToThePixel(): Promise<void> {
  const inBox = (x: number, y: number, [a, b, w, h]: readonly number[]) => x >= a! && x < a! + w! && y >= b! && y < b! + h!;
  const [red, blue, cell] = [[20, 30, 60, 40], [120, 30, 50, 100], [220, 40, 101, 81]] as const;
  const scene = (dx = 0) => (x: number, y: number): [number, number, number] | undefined =>
    inBox(x, y, red) ? [200, 30, 30] : inBox(x - dx, y, blue) ? [30, 60, 200] : inBox(x, y, cell) && !inBox(x, y, [221, 41, 99, 79]) ? [0, 0, 0] : undefined;
  const boxes = picture("boxes", scene());
  const [shapes, sampled, moved] = await Promise.all([
    imageMeasure({ source: boxes, op: "shapes" }).then((r) => r.result["shapes"] as Row[]),
    imageMeasure({ source: boxes, op: "colors", points: [{ x: 20, y: 30 }, { x: 19, y: 30 }] }).then((r) => r.result),
    imageMeasure({ source: boxes, op: "diff", other: picture("moved", scene(10)) }).then((r) => r.result["changes"] as Row[]),
  ]);
  const has = (x: number, y: number, width: number, height: number, color: string) => assert.ok(shapes.some((s) => s["x"] === x && s["y"] === y && s["width"] === width && s["height"] === height && s["color"] === color), `${color} ${x},${y} ${width}x${height} in ${JSON.stringify(shapes)}`);
  has(20, 30, 60, 40, "#c81e1e");
  has(120, 30, 50, 100, "#1e3cc8");
  has(221, 41, 99, 79, "#ffffff");
  assert.deepEqual((sampled["points"] as Row[]).map((p) => p["color"]), ["#c81e1e", "#ffffff"]);
  near((sampled["palette"] as Row[]).find((p) => p["color"] === "#1e3cc8")?.["share"], 5000 / 80000, 0.001, "blue share");
  assert.deepEqual([moved.length, Math.min(...moved.map((m) => m["x"]!)), Math.max(...moved.map((m) => m["x"]! + m["width"]!))], [2, 120, 180]);
}

/** A drawn line: flat, a spike, a rise. Its height in the chart's own units comes from two marks. */
async function drawnLine(): Promise<void> {
  const line = (x: number) => (x < 150 ? 150 : x < 170 ? 150 - (x - 150) * 5 : x < 190 ? 50 + (x - 170) * 5 : x < 250 ? 150 : x < 290 ? 150 - (x - 250) * 2 : 70);
  const drawn = picture("line", (x, y) => (x >= 20 && x < 380 && Math.abs(y - line(x)) <= (x >= 150 && x < 190 ? 3 : 1) ? [140, 110, 80] : y % 40 === 0 ? [230, 220, 210] : undefined));
  // Regression caught: beside filled bars of nearly its colour the path ran along the bars and skipped the spike.
  const barred = picture("barred", (x, y) => (Math.abs(y - line(x)) <= (x >= 150 && x < 190 ? 3 : 1) ? [140, 110, 80] : (x >= 20 && x < 150 && Math.abs(y - 150) <= 12) || (x >= 260 && x < 380 && Math.abs(y - 70) <= 12) ? [172, 145, 116] : undefined));
  const [read, along] = await Promise.all([
    imageMeasure({ source: drawn, op: "curve", color: "#8c6e50", axes: { y: [{ px: 150, value: 0 }, { px: 130, value: 1 }] }, points: [{ x: 100, y: 0 }, { x: 270, y: 0 }, { x: 390, y: 0 }] }).then((r) => r.result),
    imageMeasure({ source: barred, op: "curve", color: "#8c6e50" }).then((r) => r.result),
    assert.rejects(imageMeasure({ source: drawn, op: "curve", color: "#00ff00" }), /No line of that colour/),
  ]);
  assert.deepEqual([read["from_x"], read["to_x"]], [20, 379]);
  const highest = read["highest"] as Row;
  near(highest["x"], 170, 2, "spike x");
  near(highest["y_value"], 5, 0.2, "spike height");
  const at = read["at_x"] as Row[];
  near(at[0]?.["y_value"], 0, 0.06, "flat");
  near(at[1]?.["y_value"], 2, 0.1, "rise");
  assert.ok(at[2]?.["missing"]);
  near((along["highest"] as Row)["y"], 50, 4, "spike beside bars");
  assert.ok((along["to_x"] as number) >= 370, "and on through the bar");
}

/** A square crossing a video, 100 px a second. */
async function crossing(): Promise<void> {
  const film = join(dir, "film.mp4");
  await promisify(execFile)(ffBinary("ffmpeg")!, ["-loglevel", "error", "-f", "lavfi", "-i", "color=white:size=400x200:rate=25:duration=2", "-f", "lavfi", "-i", "color=red:size=40x40:rate=25:duration=2", "-filter_complex", "[0][1]overlay=x=100*t:y=80", "-pix_fmt", "yuv420p", film]);
  const [frames] = await Promise.all([
    imageMeasure({ source: film, op: "motion", at: 0, to: 2 }).then((r) => r.result["frames"] as Row[]),
    assert.rejects(imageMeasure({ source: film, op: "colors", at: 9 }), /2s long|2\.0\ds long/),
    assert.rejects(voiceMeasure({ source: film }), /no sound track/),
  ]);
  const last = frames.filter((f) => f["x"] !== undefined).at(-1)!;
  near(last["x"]! + last["width"]!, 100 * last["at"]! + 40, 8, "right edge of the moving square");
  near(last["y"], 80, 2, "its top");
}

/** A held A3, then a glide of four semitones up and back. */
async function heldAndGlided(): Promise<void> {
  const glide = (t: number) => 220 * 2 ** ((t < 1 ? 0 : t < 1.2 ? (t - 1) * 20 : t < 1.4 ? (1.4 - t) * 20 : 0) / 12);
  const source = tone("glide", 2, glide);
  // A song is measured by the voice taken out of it, here the glide out of another tone (vocals.ts is the check of the real one).
  const separate = async (job: string) => (assert.equal(readFileSync(join(job, "mix.wav")).readUInt16LE(22), 2, "a song goes in stereo"), copyFileSync(source, join(job, "a.wav")), { path: "the vocal" });
  const [voice, later, song] = await Promise.all([voiceMeasure({ source }).then((r) => r.result), voiceMeasure({ source, from: 1, to: 1.5 }).then((r) => r.result), voiceMeasure({ source: tone("other", 2, () => 330), song: true }, separate).then((r) => r.result)]);
  near((song["pitch"] as Record<string, Row>)["median"]?.["hz"], 220, 0.5, "the voice's pitch, not the song's");
  assert.deepEqual(song["vocal"], { path: "the vocal" });
  const pitch = voice["pitch"] as Record<string, Row>;
  near(pitch["median"]?.["hz"], 220, 0.5, "held pitch");
  assert.match(String(pitch["median"]?.["note"]), /^A3[+-]\d$/);
  near(pitch["highest"]?.["hz"], 220 * 2 ** (4 / 12), 5, "top of the glide");
  const turns = (voice["stretches"] as { turns: [number, number, string][] }[])[0]!.turns;
  near(turns.reduce((a, b) => (b[1] > a[1] ? b : a))[0], 1.2, 0.02, "when it tops");
  near((later["stretches"] as { turns: [number, number, string][] }[])[0]!.turns.reduce((a, b) => (b[1] > a[1] ? b : a))[0], 1.2, 0.02, "the same moment in a cut");
}
