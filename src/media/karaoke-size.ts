/** What a karaoke clip is made of, as its steps hand it on: the sheet (karaoke-sheet.ts), its picture (karaoke-still.ts), the frames (karaoke-frame.ts) and the film (karaoke-film.ts). */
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
