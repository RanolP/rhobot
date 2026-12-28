// Pictures of a karaoke sheet for the checks that are not about how letters look: painted here, not by Chrome (which takes half a
// second to start), the nth letter as a block.
import type { Pictured } from "../src/media/karaoke-frame.ts";
import { WIDTH, type Sheet } from "../src/media/karaoke-size.ts";
import { ROUGH } from "./check-video.ts";

/** Where the nth letter's block lies on the sheet and on the screen, in points of the full picture. */
export const blockAt = (n: number) => ({ x: 256 + 128 * n, width: 128 });

/** A sheet's picture: every letter white, and #FFA8FF where it is filled, on this grey, or on nothing (what is under the film then shows). */
export function blocks(sheet: Sheet, grey?: number): Pictured {
  const [width, height] = [WIDTH, sheet.height].map((n) => n / ROUGH.shrink) as [number, number];
  const planes = [Buffer.alloc(width * height, grey ?? 16), Buffer.alloc((width * height) / 4, 128), Buffer.alloc((width * height) / 4, 128), Buffer.alloc(width * height, grey === undefined ? 0 : 255)] as Pictured["stills"]["planes"];
  const edges = sheet.sweeps.map((_, n): [number, number] => [blockAt(n).x / ROUGH.shrink, (blockAt(n).x + blockAt(n).width) / ROUGH.shrink]);
  for (const [n, s] of sheet.sweeps.entries()) for (const [y, colour] of [[s.plainY, [235, 128, 128, 255]], [s.sheetY, [182, 157, 163, 255]]] as const) for (const [p, value] of colour.entries()) {
    // Colour is kept for every other point.
    const [d, stride] = p === 0 || p === 3 ? [ROUGH.shrink, width] : [ROUGH.shrink * 2, width / 2];
    for (let row = y / d; row < (y + s.h) / d; row++) planes[p]!.fill(value, row * stride + blockAt(n).x / d, row * stride + (blockAt(n).x + blockAt(n).width) / d);
  }
  return { stills: { width, planes }, edges };
}
