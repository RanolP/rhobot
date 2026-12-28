/** The frames of a karaoke clip out of its sheet's one picture, reckoned here: no Chrome and no FFmpeg. */
import { HEIGHT, WIDTH, type Sheet, type Sweep } from "./karaoke-size.ts";

/** A sheet's places in a film `shrink` times smaller. */
export const smaller = (sheet: Sheet, shrink: number): Sheet => ({
  ...sheet, height: sheet.height / shrink,
  shows: sheet.shows.map((s) => ({ ...s, x: s.x / shrink, y: s.y / shrink, w: s.w / shrink, h: s.h / shrink, sheetY: s.sheetY / shrink, ...(s.sheetX === undefined ? {} : { sheetX: s.sheetX / shrink }) })),
  sweeps: sheet.sweeps.map((s) => ({ ...s, y: s.y / shrink, h: s.h / shrink, sheetY: s.sheetY / shrink, plainY: s.plainY / shrink })),
});

/** A sheet's picture, and the left and right edge of each letter that is filled. */
export type Pictured = { stills: Picture; edges: [number, number][] };

/** The share filled at a time. */
export function filled(points: readonly [number, number][], t: number): number {
  const n = points.findIndex((p) => p[0] > t);
  if (n < 1) return n === 0 ? 0 : 1;
  const [[a, from], [b, to]] = [points[n - 1]!, points[n]!];
  return from + ((to - from) * (t - a)) / (b - a);
}

/** Planes of a YUV 4:2:0 picture, one after the other as FFmpeg takes them, and how opaque each of its points is. */
export type Picture = { width: number; planes: [Buffer, Buffer, Buffer, Buffer] };
export const planesOf = (bytes: Buffer): Picture["planes"] => {
  const size = bytes.length / 2.5;
  return [bytes.subarray(0, size), bytes.subarray(size, size * 1.25), bytes.subarray(size * 1.25, size * 1.5), bytes.subarray(size * 1.5, size * 2.5)];
};
/** One picture `share` of the way from another: each point has the colour of whichever of them is there. */
export function mix(before: Buffer, after: Buffer, share: number, out: Buffer, width: number): void {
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

/** A clip from its beginning, of a sheet already `shrink` times smaller: a frame, changed in place, and what brings it on to the nth. */
export function play({ stills, edges }: Pictured, sheet: Sheet, fps: number, shrink: number): { frame: Buffer; to: (n: number) => void } {
  const width = WIDTH / shrink;
  const frame = Buffer.alloc(((width * HEIGHT) / shrink) * 2.5);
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
