/**
 * Films a karaoke clip without drawing any frame in a browser. Everything the clip will ever show is one still page, the sheet: Chrome takes its picture
 * once, and each frame is made from the one before it by copying the few rectangles that changed out of that picture, straight into FFmpeg.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { openShell } from "../browser/shell.ts";
import { videoInput } from "./karaoke-picture.ts";
import { ffBinary } from "./video.ts";

export const [WIDTH, HEIGHT, FPS] = [1920, 1080, 30];
/** From `at` on the screen shows, at x and y, what lies on the sheet at x and `sheetY`. Later ones in the list lie over earlier ones. */
export type Show = { at: number; x: number; y: number; w: number; h: number; sheetX?: number; sheetY: number };
/** A letter that is filled from its left: points of [when, what share is filled], none before `after`. The sheet has its box as `.done [data-sweep="<its number>"]`, filled; only the band of height h is its own. `plainY` is where the same letter lies unfilled. */
export type Sweep = { points: [number, number][]; after: number; y: number; h: number; sheetY: number; plainY: number };
export type Sheet = { html: string; height: number; seconds: number; shows: Show[]; sweeps: Sweep[] };

/** Which frames of a clip are made, from..to (not included). after: the picture the clip before ends with, over which this one's first `over` frames come up. last: is given this one's own. */
export type Join = { from: number; to: number; over: number; after?: Promise<Buffer>; last?: (frame: Buffer) => void; behind?: Behind; behindBefore?: Behind };
/** A video under a clip, and its second at the clip's beginning (may lie before its own). behindBefore: the clip before's, at the moment this one's first frame comes. */
export type Behind = { file: string; at: number; crop?: string };

/** The video made a ground for letters: so small that its own writing and lines go soft, and dark. */
const GROUND = "scale=480:270:force_original_aspect_ratio=increase:out_color_matrix=bt709:out_range=tv,crop=480:270,format=yuv420p,lutyuv=y=16+(val-16)*0.42:u=128+(val-128)*0.65:v=128+(val-128)*0.65";

/** The share filled at a time. */
export function filled(points: readonly [number, number][], t: number): number {
  const n = points.findIndex((p) => p[0] > t);
  if (n < 1) return n === 0 ? 0 : 1;
  const [[a, from], [b, to]] = [points[n - 1]!, points[n]!];
  return from + ((to - from) * (t - a)) / (b - a);
}

/** Planes of a YUV 4:2:0 picture, one after the other as FFmpeg takes them, and how opaque each of its points is. */
type Picture = { width: number; planes: [Buffer, Buffer, Buffer, Buffer] };
const planesOf = (bytes: Buffer): Picture["planes"] => {
  const size = bytes.length / 2.5;
  return [bytes.subarray(0, size), bytes.subarray(size, size * 1.25), bytes.subarray(size * 1.25, size * 1.5), bytes.subarray(size * 1.5, size * 2.5)];
};
/** One picture `share` of the way from another: each point has the colour of whichever of them is there. */
function mix(before: Buffer, after: Buffer, share: number, out: Buffer, width: number): void {
  const [a, b, o] = [before, after, out].map((x) => planesOf(x)) as [Picture["planes"], Picture["planes"], Picture["planes"]];
  for (let i = 0; i < o[3].length; i++) {
    const [p, q] = [a[3][i]! * (1 - share), b[3][i]! * share];
    o[3][i] = p + q + 0.5;
    o[0][i] = a[0][i]! + (p + q === 0 ? 0 : ((b[0][i]! - a[0][i]!) * q) / (p + q)) + 0.5;
  }
  for (let i = 0; i < o[1].length; i++) {
    const at = Math.floor(i / (width / 2)) * 2 * width + (i % (width / 2)) * 2;
    const [p, q] = [a[3][at]! * (1 - share), b[3][at]! * share];
    const part = p + q === 0 ? 0 : q / (p + q);
    for (const c of [1, 2] as const) o[c][i] = a[c][i]! + (b[c][i]! - a[c][i]!) * part + 0.5;
  }
}
/** Copies the columns x0..x1 of a band. y, sheetY and h are even, so a sheet that is also filmed at a quarter of its size has them in eights. */
function copy(from: Picture, to: Picture, x0: number, x1: number, sheetX: number, sheetY: number, y: number, h: number): void {
  for (const [p, plane] of from.planes.entries()) {
    const d = p === 0 || p === 3 ? 1 : 2;
    const [left, right, source, stride] = [Math.floor(x0 / d), Math.ceil(x1 / d), Math.floor(sheetX / d), from.width / d];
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
  const [luma, , , there] = stills.planes;
  return sweeps.every((s, k) => {
    let lost = 0;
    for (let row = 0; row < s.h; row++) {
      const [plain, done] = [s.plainY, s.sheetY].map((y) => {
        const line = (y + row) * stills.width;
        return luma.subarray(line + edges[k]![0], line + edges[k]![1]).reduce((n, v, x) => n + Number(v < OUTLINE && there[line + edges[k]![0] + x]! > 127), 0);
      }) as [number, number];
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

/** A sheet's places in a film `shrink` times smaller. */
const smaller = (sheet: Sheet, shrink: number): Sheet => ({
  ...sheet, height: sheet.height / shrink,
  shows: sheet.shows.map((s) => ({ ...s, x: s.x / shrink, y: s.y / shrink, w: s.w / shrink, h: s.h / shrink, sheetY: s.sheetY / shrink, ...(s.sheetX === undefined ? {} : { sheetX: s.sheetX / shrink }) })),
  sweeps: sheet.sweeps.map((s) => ({ ...s, y: s.y / shrink, h: s.h / shrink, sheetY: s.sheetY / shrink, plainY: s.plainY / shrink })),
});

/** A sheet's picture, and the left and right edge of each letter that is filled. */
export type Pictured = { stills: Picture; edges: [number, number][] };

/** Opens Chrome for a few clips; close it when they are filmed. Fewer than FPS and shrink (1, 2 or 4: the picture's sides are divided by it) make a rough film, for a check that looks at single frames. painted: pictures the sheets instead of Chrome, for a check that is not about letters. */
export async function openStudio(fps: number = FPS, shrink = 1, painted?: (sheet: Sheet) => Pictured): Promise<{ film: (sheet: Sheet, out: string, join: Join) => Promise<void>; close: () => Promise<void> }> {
  const ffmpeg = ffBinary("ffmpeg");
  if (ffmpeg === undefined) throw new Error("FFmpeg is not installed");
  const shell = painted ? undefined : await openShell();
  const [width, high] = [WIDTH / shrink, HEIGHT / shrink];

  const picture = async (sheet: Sheet): Promise<Pictured> => {
    if (shell === undefined) return painted!(sheet);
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

  const film = async (full: Sheet, out: string, join: Join): Promise<void> => {
    const sheet = smaller(full, shrink);
    let { stills, edges } = await picture(full);
    if (sheet.sweeps.some((_, k) => edges[k] === undefined)) throw new Error("a letter to fill is not on the sheet");
    for (let again = 0; !whole(stills, sheet.sweeps, edges); again++) {
      if (again === 4) throw new Error("Chrome leaves letters out of the picture");
      ({ stills, edges } = await picture(full));
    }
    /** The clip from its beginning: a frame, and what brings it on to a time. */
    const play = () => {
      const frame = Buffer.alloc(width * high * 2.5);
      const screen: Picture = { width, planes: planesOf(frame) };
      const shows = [...sheet.shows].sort((a, b) => a.at - b.at);
      const letters = sheet.sweeps.map((s, k) => ({ ...s, reached: edges[k]![0], left: edges[k]![0], right: edges[k]![1] }));
      const to = (n: number) => {
        const t = n / fps;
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
    // Under the letters: this clip's video, coming up over the one before's as the letters do. Where there is none it is black.
    const under = [...(before ? [{ of: join.behindBefore, from: 0, frames: join.over + 1 }] : []), { of: join.behind, from: join.from / fps, frames: join.to - join.from }];
    const inputs = under.flatMap(({ of, from, frames }) => (of ? ["-ss", String(Math.max(0, of.at + from)), "-t", String(frames / fps + 1), "-an", ...videoInput(of.file)] : []));
    // The black is made in the graph, not an input of its own: with a second input FFmpeg sleeps 10 ms whenever the next frame is not in the pipe yet, which
    // took most of the time (120 small frames in 0.7 s, not 0.2). A video must be one; then more frames wait in the queue.
    const queue = inputs.length > 0 ? ["-thread_queue_size", "32"] : [];
    const grounds = under.map(({ of, from, frames }, i) => `${of ? `[${under.slice(0, i + 1).filter((u) => u.of).length}:v]` : `color=black:s=${width}x${high}:r=${fps},`}${of ? `${of.crop ? `${of.crop},` : ""}fps=${fps},${GROUND},scale=${width}:${high}:flags=fast_bilinear,setsar=1,tpad=start_duration=${Math.max(0, -of.at - from)}:stop=-1:stop_mode=clone,` : ""}trim=end_frame=${frames},settb=1/${fps},setpts=N,format=yuv420p[g${i}]`);
    const graph = [...grounds, ...(before ? [`[g0][g1]xfade=duration=${join.over / fps}:offset=0[g]`] : []), `[${before ? "g" : "g0"}][0:v]overlay=format=yuv420:eof_action=pass,format=yuv420p[out]`].join(";");
    const encode = spawn(ffmpeg, ["-loglevel", "error", ...queue, "-f", "rawvideo", "-pix_fmt", "yuva420p", "-s", `${width}x${high}`, "-r", String(fps), "-i", "-", ...inputs, "-filter_complex", graph, "-map", "[out]", "-frames:v", String(join.to - join.from), "-r", String(fps), "-c:v", "libx264", "-preset", "superfast", "-crf", "23", ...colour, "-video_track_timescale", "15360", "-y", out], { stdio: ["pipe", "ignore", "pipe"] });
    const done = ended(encode);
    done.catch(() => {});
    encode.stdin.on("error", () => {});
    for (let n = 0; n < join.to; n++) {
      to(n);
      if (n < join.from) continue;
      const share = (n - join.from + 1) / (join.over + 1);
      const fading = before !== undefined && share < 1;
      if (fading) mix(before, frame, share, mixed, width);
      // The frame is changed in place, so FFmpeg must have taken it before the next one is made.
      const failed = await new Promise<Error | null | undefined>((r) => encode.stdin.write(fading ? mixed : frame, r));
      if (failed) break;
    }
    encode.stdin.end();
    await done;
  };
  return { film, close: async () => shell?.close() };
}
