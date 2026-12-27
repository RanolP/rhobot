// Checks: image_measure against pictures whose right answer is known, and what neither measure opens (videos and voices: measure-moving.ts). Run alone: node scripts/checks/measure.ts.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { formatOf, imageMeasure, voiceMeasure } from "../../src/media/measure.ts";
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
type Row = Record<string, number & string>;

try {
  assert.deepEqual([[0x89, 0x50, 0x4e, 0x47], [0xff, 0xd8, 0xff, 0xe0], [0xff, 0xf1, 0x50], [0xff, 0xfb, 0x90], [0x3c, 0x68, 0x74, 0x6d]].map((b) => formatOf(new Uint8Array(b))), ["image", "image", "aac", "mp3", undefined]);
  // A playlist that names other files is no format this opens.
  await assert.rejects(voiceMeasure({ source: (writeFileSync(join(dir, "x.wav"), "#EXTM3U\n/etc/passwd\n"), join(dir, "x.wav")) }), /Not a picture, video or sound/);
  await assert.rejects(imageMeasure({ source: "http://127.0.0.1:1/a.png", op: "colors" }), /local/);

  await together(boxesToThePixel, drawnLine);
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
