// Checks: image_edit. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import { imageEdit, type ImageEditArgs } from "../../src/media/image.ts";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  // The tool hands the preview on: src/tools/measure. Regression caught: a small result is enlarged, or the crop lands elsewhere than x, y.
  if (process.platform === "darwin") {
    // 1600x800 blue with four single red pixels: a crop that starts on one must start red (sips cuts the centre for offset 0 0).
    const [w, h] = [1600, 800];
    const raw = Buffer.alloc(h * (1 + w * 3));
    const red = (x: number, y: number) => (x === 0 || x === 1000) && (y === 0 || y === 500);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw[y * (1 + w * 3) + 1 + x * 3 + (red(x, y) ? 0 : 2)] = 255;
    const chunk = (type: string, data: Buffer) => {
      const body = Buffer.concat([Buffer.from(type), data]);
      const [len, crc] = [Buffer.alloc(4), Buffer.alloc(4)];
      len.writeUInt32BE(data.length);
      crc.writeUInt32BE(crc32(body));
      return Buffer.concat([len, body, crc]);
    };
    const ihdr = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 8, 2, 0, 0, 0]);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    const source = join(tmp, "image-edit.png");
    await writeFile(source, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]));
    const look = async (args: Partial<ImageEditArgs>) => {
      const { result, preview } = await imageEdit({ source, ...args });
      assert.equal(preview.mimeType, "image/png");
      const png = Buffer.from(preview.data, "base64");
      const idat: Buffer[] = [];
      for (let at = 8; at < png.length; at += 12 + png.readUInt32BE(at)) if (png.toString("latin1", at + 4, at + 8) === "IDAT") idat.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
      const pixel = inflateSync(Buffer.concat(idat)); // the first pixel is stored as it is under every PNG filter
      return { result, shown: [png.readUInt32BE(16), png.readUInt32BE(20)], red: pixel[1]! > pixel[3]! };
    };
    // The source is no PNG: sips tells its size. The picture shown is the file made.
    const dot = async () => {
      const gif = join(tmp, "dot.gif");
      await writeFile(gif, Buffer.from("R0lGODdhAQABAIAAAP8AAAAAACwAAAAAAQABAAACAkQBADs=", "base64"));
      const { path, preview, ...sizes } = await imageEdit({ source: gif });
      assert.deepEqual(sizes, { source: { width: 1, height: 1 }, result: { width: 1, height: 1 } });
      assert.deepEqual(preview, { data: (await readFile(path)).toString("base64"), mimeType: "image/png" });
    };
    await Promise.all([
      dot(),
      look({}).then(({ red: _, ...whole }) => assert.deepEqual(whole, { result: { width: 1600, height: 800 }, shown: [768, 384] })),
      ...[[1000, 500], [1000, 0], [0, 500], [0, 0]].map(async ([x = 0, y = 0]) => assert.deepEqual(await look({ crop: { x, y, width: 16, height: 16 } }), { result: { width: 16, height: 16 }, shown: [16, 16], red: true }, `crop at ${x},${y}`)),
    ]);
  }
  passed = true;
} finally {
  await finish(passed);
}
