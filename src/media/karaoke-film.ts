/**
 * Films a karaoke clip without drawing any frame in a browser. Everything the clip will ever show is one still page, the sheet: Chrome takes its picture
 * once, and each frame is made from the one before it by copying the few rectangles that changed out of that picture, straight into FFmpeg.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { ffBinary } from "./video.ts";

export const [WIDTH, HEIGHT, FPS] = [1920, 1080, 30];
/** From `at` on the screen shows, at x and y, what lies on the sheet at x and `sheetY`. Later ones in the list lie over earlier ones. */
export type Show = { at: number; x: number; y: number; w: number; h: number; sheetX?: number; sheetY: number };
/** A letter that is filled from its left: points of [when, what share is filled], none before `after`. The sheet has its box as `.done [data-sweep="<its number>"]`, filled; only the band of height h is its own. `plainY` is where the same letter lies unfilled. */
export type Sweep = { points: [number, number][]; after: number; y: number; h: number; sheetY: number; plainY: number };
export type Sheet = { html: string; height: number; seconds: number; shows: Show[]; sweeps: Sweep[] };

/** Which frames of a clip are made, from..to (not included). after: the picture the clip before ends with, over which this one's first `over` frames come up. last: is given this one's own. */
export type Join = { from: number; to: number; over: number; after?: Promise<Buffer>; last?: (frame: Buffer) => void };

/** The share filled at a time. */
export function filled(points: readonly [number, number][], t: number): number {
  const n = points.findIndex((p) => p[0] > t);
  if (n < 1) return n === 0 ? 0 : 1;
  const [[a, from], [b, to]] = [points[n - 1]!, points[n]!];
  return from + ((to - from) * (t - a)) / (b - a);
}

/** Planes of a YUV 4:2:0 picture, one after the other as FFmpeg takes them. */
type Picture = { height: number; planes: [Buffer, Buffer, Buffer] };
const planesOf = (bytes: Buffer, height: number): Picture["planes"] => {
  const size = WIDTH * height;
  return [bytes.subarray(0, size), bytes.subarray(size, size * 1.25), bytes.subarray(size * 1.25, size * 1.5)];
};
/** Copies the columns x0..x1 of a band. y, sheetY and h are even. */
function copy(from: Picture, to: Picture, x0: number, x1: number, sheetX: number, sheetY: number, y: number, h: number): void {
  for (const [p, plane] of from.planes.entries()) {
    const d = p === 0 ? 1 : 2;
    const [left, right, source, stride] = [Math.floor(x0 / d), Math.ceil(x1 / d), Math.floor(sheetX / d), WIDTH / d];
    for (let row = 0; row < h / d; row++) {
      const at = (sheetY / d + row) * stride + source;
      plane.copy(to.planes[p]!, (y / d + row) * stride + left, at, at + right - left);
    }
  }
}

/** Luma of the letters' dark outline, below that of every ground. */
const OUTLINE = 27;
/** Whether every letter is whole on the picture. A busy Chrome may leave letters out of a strip of it; a letter and its filled twin have the same outline, unless one of them lies in such a strip. */
export function whole(stills: Picture, sweeps: readonly Pick<Sweep, "h" | "sheetY" | "plainY">[], edges: readonly [number, number][]): boolean {
  const luma = stills.planes[0];
  return sweeps.every((s, k) => {
    let lost = 0;
    for (let row = 0; row < s.h; row++) {
      const [plain, done] = [s.plainY, s.sheetY].map((y) => luma.subarray((y + row) * WIDTH + edges[k]![0], (y + row) * WIDTH + edges[k]![1]).reduce((n, v) => n + Number(v < OUTLINE), 0)) as [number, number];
      if (Math.min(plain, done) === 0 && Math.max(plain, done) >= 6) lost++;
    }
    return lost < 4;
  });
}

/** What an FFmpeg run ends with: its output, or its complaint. */
const ended = (p: ChildProcess): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const [out, err]: Buffer[][] = [[], []];
    p.stdout?.on("data", (d: Buffer) => out!.push(d));
    p.stderr?.on("data", (d: Buffer) => err!.push(d));
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve(Buffer.concat(out!)) : reject(new Error(`FFmpeg: ${Buffer.concat(err!).toString().trim().slice(-600)}`))));
  });

/** The sheet is pictured in screens of this height: Chrome draws no picture of more than 16,384 pixels. */
const SHOT = 5400;

/** Opens Chrome for a few clips; close it when they are filmed. */
export async function openStudio(): Promise<{ film: (sheet: Sheet, out: string, join: Join) => Promise<void>; close: () => Promise<void> }> {
  const ffmpeg = ffBinary("ffmpeg");
  if (ffmpeg === undefined) throw new Error("FFmpeg is not installed");
  const { CHROME_PATHS } = await import("../browser/hub.ts");
  const executablePath = CHROME_PATHS.find((p) => existsSync(p));
  if (executablePath === undefined) throw new Error("no Chrome/Chromium found; install Google Chrome");
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath, headless: true });

  /** The sheet's picture, and the left and right edge of each letter that is filled. */
  const picture = async (sheet: Sheet): Promise<{ stills: Picture; edges: [number, number][] }> => {
    const context = await browser.newContext({ viewport: { width: WIDTH, height: SHOT }, offline: true });
    try {
      const page = await context.newPage();
      const shots = Math.ceil(sheet.height / SHOT);
      await page.setContent(sheet.html);
      const edges = await page.evaluate(async (height) => {
        document.body.style.height = `${height}px`;
        await document.fonts.ready;
        const found: [number, number][] = [];
        for (const el of document.querySelectorAll<HTMLElement>(".done [data-sweep]")) {
          const { left, right } = el.getBoundingClientRect();
          found[Number(el.dataset["sweep"])] = [Math.round(left), Math.round(right)];
        }
        return found;
      }, shots * SHOT);
      const decode = spawn(ffmpeg, ["-loglevel", "error", "-f", "image2pipe", "-c:v", "mjpeg", "-i", "-", "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p", "-f", "rawvideo", "-"], { stdio: ["pipe", "pipe", "pipe"] });
      const raw = ended(decode);
      raw.catch(() => {});
      decode.stdin.on("error", () => {});
      for (let k = 0; k < shots; k++) {
        await page.evaluate((y) => window.scrollTo(0, y), k * SHOT);
        decode.stdin.write(await page.screenshot({ type: "jpeg", quality: 100 }));
      }
      decode.stdin.end();
      const bytes = await raw;
      const one = WIDTH * SHOT * 1.5;
      if (bytes.length !== one * shots) throw new Error(`the sheet's picture is ${bytes.length} bytes, not ${one * shots}`);
      const parts = Array.from({ length: shots }, (_, k) => planesOf(bytes.subarray(k * one, (k + 1) * one), SHOT));
      return { stills: { height: shots * SHOT, planes: [0, 1, 2].map((p) => Buffer.concat(parts.map((x) => x[p]!))) as Picture["planes"] }, edges };
    } finally {
      await context.close().catch(() => {});
    }
  };

  const film = async (sheet: Sheet, out: string, join: Join): Promise<void> => {
    let { stills, edges } = await picture(sheet);
    if (sheet.sweeps.some((_, k) => edges[k] === undefined)) throw new Error("a letter to fill is not on the sheet");
    for (let again = 0; !whole(stills, sheet.sweeps, edges); again++) {
      if (again === 4) throw new Error("Chrome leaves letters out of the picture");
      ({ stills, edges } = await picture(sheet));
    }
    /** The clip from its beginning: a frame, and what brings it on to a time. */
    const play = () => {
      const frame = Buffer.alloc(WIDTH * HEIGHT * 1.5);
      const screen: Picture = { height: HEIGHT, planes: planesOf(frame, HEIGHT) };
      const shows = [...sheet.shows].sort((a, b) => a.at - b.at);
      const letters = sheet.sweeps.map((s, k) => ({ ...s, reached: edges[k]![0], left: edges[k]![0], right: edges[k]![1] }));
      const to = (n: number) => {
        const t = n / FPS;
        while (shows[0] !== undefined && shows[0].at <= t + 1e-6) {
          const { x, y, w, h, sheetX = x, sheetY } = shows.shift()!;
          copy(stills, screen, x, x + w, sheetX, sheetY, y, h);
        }
        for (const s of letters) {
          if (s.reached >= s.right || t < s.after || t < s.points[0]![0]) continue;
          const until = Math.round(s.left + filled(s.points, t) * (s.right - s.left));
          if (until <= s.reached) continue;
          copy(stills, screen, s.reached, until, s.reached, s.sheetY, s.y, s.h);
          s.reached = until;
        }
      };
      return { frame, to };
    };
    if (join.last) {
      // The next clip waits for this picture: it is made ahead of the film.
      const ahead = play();
      for (let n = 0; n < join.to; n++) ahead.to(n);
      join.last(ahead.frame);
    }
    const before = await join.after;
    const { frame, to } = play();
    const mixed = Buffer.alloc(before ? frame.length : 0);
    const colour = ["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"];
    const encode = spawn(ffmpeg, ["-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", `${WIDTH}x${HEIGHT}`, "-r", String(FPS), "-i", "-", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "17", ...colour, "-video_track_timescale", "15360", "-y", out], { stdio: ["pipe", "ignore", "pipe"] });
    const done = ended(encode);
    done.catch(() => {});
    encode.stdin.on("error", () => {});
    for (let n = 0; n < join.to; n++) {
      to(n);
      if (n < join.from) continue;
      const share = (n - join.from + 1) / (join.over + 1);
      const fading = before !== undefined && share < 1;
      if (fading) for (let i = 0; i < mixed.length; i++) mixed[i] = before[i]! + (frame[i]! - before[i]!) * share;
      // The frame is changed in place, so FFmpeg must have taken it before the next one is made.
      const failed = await new Promise<Error | null | undefined>((r) => encode.stdin.write(fading ? mixed : frame, r));
      if (failed) break;
    }
    encode.stdin.end();
    await done;
  };
  return { film, close: () => browser.close().catch(() => {}) };
}
