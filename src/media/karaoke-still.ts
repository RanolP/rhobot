/** The picture of a karaoke clip's sheet, as Chrome paints it. */
import { spawn } from "node:child_process";
import { openShell } from "../browser/shell.ts";
import { ended } from "./ff.ts";
import { planesOf, smaller, whole, type Picture, type Pictured } from "./karaoke-frame.ts";
import { WIDTH, type Sheet } from "./karaoke-size.ts";

/** The sheet is pictured in screens of this height: Chrome draws no picture of more than 16,384 pixels. */
const SHOT = 5400;

/** Opens Chrome for a few sheets. A picture's sides are `shrink` times smaller than the sheet's. */
export async function openStills(ffmpeg: string, shrink: number): Promise<{ picture: (sheet: Sheet) => Promise<Pictured>; close: () => Promise<void> }> {
  const shell = await openShell();
  const width = WIDTH / shrink;

  const taken = async (sheet: Sheet): Promise<Pictured> => {
    const shots = Math.ceil(sheet.height / SHOT);
    // FFmpeg takes them as one stream, so all are of one height: a short sheet's only one is no higher than it.
    const tall = shots === 1 ? Math.ceil(sheet.height / 8) * 8 : SHOT;
    const page = await shell.newPage({ width: WIDTH, height: tall });
    try {
      await page.setContent(sheet.html);
      const edges = await page.evaluate(async ({ height, shrink }) => {
        document.body.style.height = `${height}px`;
        // Laid out once, it knows which fonts to wait for.
        document.body.getBoundingClientRect();
        await document.fonts.ready;
        const found: [number, number][] = [];
        for (const el of document.querySelectorAll<HTMLElement>(".done [data-sweep]")) {
          const { left, right } = el.getBoundingClientRect();
          found[Number(el.dataset["sweep"])] = [Math.round(left / shrink), Math.round(right / shrink)];
        }
        return found;
      }, { height: shots * tall, shrink });
      const decode = spawn(ffmpeg, ["-loglevel", "error", "-f", "image2pipe", "-c:v", "png", "-i", "-", "-vf", "format=rgba,scale=out_color_matrix=bt709:out_range=tv,format=yuva420p", "-f", "rawvideo", "-"], { stdio: ["pipe", "pipe", "pipe"] });
      const raw = ended(decode);
      raw.catch(() => {});
      decode.stdin.on("error", () => {});
      // What the sheet leaves empty is see-through. Asked of Chrome itself, which then packs the picture in a third of the time.
      await page.send("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } });
      for (let k = 0; k < shots; k++) {
        if (k > 0) await page.evaluate((y: number) => new Promise<void>((r) => { window.scrollTo(0, y); requestAnimationFrame(() => requestAnimationFrame(() => r())); }), k * SHOT);
        const shot = await page.send("Page.captureScreenshot", { format: "png", optimizeForSpeed: true, captureBeyondViewport: shots > 1, clip: { x: 0, y: k * tall, width: WIDTH, height: tall, scale: 1 / shrink } });
        decode.stdin.write(Buffer.from(shot["data"], "base64"));
      }
      decode.stdin.end();
      const bytes = await raw;
      const one = (width * tall * 2.5) / shrink;
      if (bytes.length !== one * shots) throw new Error(`the sheet's picture is ${bytes.length} bytes, not ${one * shots}`);
      const parts = Array.from({ length: shots }, (_, k) => planesOf(bytes.subarray(k * one, (k + 1) * one)));
      return { stills: { width, planes: [0, 1, 2, 3].map((p) => Buffer.concat(parts.map((x) => x[p]!))) as Picture["planes"] }, edges };
    } finally {
      await page.close().catch(() => {});
    }
  };

  const picture = async (sheet: Sheet): Promise<Pictured> => {
    const { sweeps } = smaller(sheet, shrink);
    for (let again = 0; again < 5; again++) {
      const got = await taken(sheet);
      if (sweeps.some((_, k) => got.edges[k] === undefined)) throw new Error("a letter to fill is not on the sheet");
      if (whole(got.stills, sweeps, got.edges)) return got;
    }
    throw new Error("Chrome leaves letters out of the picture");
  };
  return { picture, close: () => shell.close() };
}
