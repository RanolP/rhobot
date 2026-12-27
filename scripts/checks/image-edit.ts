// Checks: image_edit. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import type { AgentTools } from "../../src/threads/agent-thread.ts";
import { toolResult } from "../../src/threads/tool-result.ts";
import { toolCatalog } from "../../src/threads/tools.ts";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  // image_edit shows its result. Regression caught: only a temp path comes back (agents cannot Read there, so a cut that misses the face is sent unseen), a small result is enlarged, or the crop lands elsewhere than x, y.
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
    const edit = toolCatalog({ tools: {} as AgentTools, deps: {} }).find((t) => t.name === "image_edit")!;
    const look = async (args: object) => {
      const { content, isError } = await toolResult(() => edit.run({ source, ...args }));
      assert.equal(isError, undefined, JSON.stringify(content));
      const [text, image] = content;
      assert.ok(text?.type === "text" && image?.type === "image" && image.mimeType === "image/png");
      const png = Buffer.from(image.data, "base64");
      const idat: Buffer[] = [];
      for (let at = 8; at < png.length; at += 12 + png.readUInt32BE(at)) if (png.toString("latin1", at + 4, at + 8) === "IDAT") idat.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
      const pixel = inflateSync(Buffer.concat(idat)); // the first pixel is stored as it is under every PNG filter
      return { result: (JSON.parse(text.text) as { result: unknown }).result, shown: [png.readUInt32BE(16), png.readUInt32BE(20)], red: pixel[1]! > pixel[3]! };
    };
    await Promise.all([
      look({}).then(({ red: _, ...whole }) => assert.deepEqual(whole, { result: { width: 1600, height: 800 }, shown: [768, 384] })),
      ...[[1000, 500], [1000, 0], [0, 500], [0, 0]].map(async ([x, y]) => assert.deepEqual(await look({ crop: { x, y, width: 16, height: 16 } }), { result: { width: 16, height: 16 }, shown: [16, 16], red: true }, `crop at ${x},${y}`)),
    ]);
  }
  passed = true;
} finally {
  await finish(passed);
}
