/**
 * Where things are on the work pane's canvas: the size and home of each window, and the camera over them. Pure geometry.
 * World units are pixels at zoom 1; a point p of the world is drawn at p * k + (x, y) of the pane.
 */
import type { WorkApp } from "./work.ts";

export type Size = { w: number; h: number };
export type Spot = { x: number; y: number };
export type Rect = Spot & Size;
export type Cam = Spot & { k: number };

/** How the user left one desk: the windows they moved, and the camera while they hold it (none: it follows the work). */
export type Desk = { spots: Partial<Record<WorkApp, Spot>>; cam?: Cam };
const DESKS_MAX = 100;
const isSpot = (v: unknown): v is Spot => typeof v === "object" && v !== null && Number.isFinite((v as Spot).x) && Number.isFinite((v as Spot).y);

/** The desks a browser kept, by source id, least recently touched first; what does not read as a desk is left out. */
export function readDesks(raw: string | null): [string, Desk][] {
  try {
    const v = JSON.parse(raw ?? "[]") as unknown;
    return (Array.isArray(v) ? v : []).flatMap((e: unknown): [string, Desk][] => {
      if (!Array.isArray(e) || typeof e[0] !== "string" || typeof e[1] !== "object" || e[1] === null) return [];
      const { spots, cam } = e[1] as { spots?: unknown; cam?: unknown };
      return [[e[0], {
        spots: Object.fromEntries(Object.entries(spots ?? {}).filter(([, s]) => isSpot(s))),
        ...(isSpot(cam) && (cam as Cam).k >= ZOOM.min && (cam as Cam).k <= ZOOM.max ? { cam: cam as Cam } : {}),
      }]];
    });
  } catch {
    return [];
  }
}

/** The desks with this one as it is now; one left just as it came takes no room. */
export function writeDesk(raw: string | null, id: string, desk: Desk): string {
  const others = readDesks(raw).filter(([k]) => k !== id);
  const touched = desk.cam !== undefined || Object.keys(desk.spots).length > 0;
  return JSON.stringify([...others, ...(touched ? [[id, desk] as const] : [])].slice(-DESKS_MAX));
}

/** Room kept above a window for rhobot, who sits on its top edge. */
export const SEAT = 76;
export const ZOOM = { min: 0.25, max: 2 };
/** How near the pane's edge a followed window may come. */
const EDGE = 14;
const GAP = 32;

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

/** Column, row, and a nudge off the grid: windows someone put down, not tiles. The two used most share a column, so both stay in sight. */
const HOME: Record<WorkApp, readonly [number, number, number, number]> = {
  editor: [0, 0, 0, 0],
  terminal: [0, 1, 22, 0],
  browser: [1, 0, 0, 10],
  web: [-1, 0, 0, 14],
  memory: [2, 0, 0, 0],
  tools: [-1, 1, -18, 8],
};

/** A window's size on a pane this big: narrower than the pane, so the ones beside it show, and two rows (with their seats) fit its height. */
export function windowSize(app: WorkApp, pane: Size): Size {
  const w = Math.round(clamp(pane.w * 0.8, 300, 640));
  const h = Math.round(clamp((pane.h - 2 * SEAT - 2 * EDGE) / 2, 200, 380));
  // A browser is as tall as its page (1280×800) and a few steps under it need.
  // The memory's documents get the same height to be read in.
  return { w, h: app === "browser" || app === "memory" ? Math.round(clamp(w * 0.625 + 200, h, 2 * h + SEAT)) : h };
}

export function windowHome(app: WorkApp, pane: Size): Rect {
  const { w, h } = windowSize("terminal", pane);
  const [col, row, dx, dy] = HOME[app];
  return { x: col * (w + GAP) + dx, y: row * (h + SEAT) + dy, ...windowSize(app, pane) };
}

/** What must be in sight to watch a window: itself and the seat above it. */
export const withSeat = (r: Rect): Rect => ({ x: r.x, y: r.y - SEAT, w: r.w, h: r.h + SEAT });

/** The camera that puts r in the middle of the pane at zoom 1. */
export const center = (r: Rect, pane: Size): Cam => ({ x: Math.round((pane.w - r.w) / 2 - r.x), y: Math.round((pane.h - r.h) / 2 - r.y), k: 1 });

/** The camera moved only as far as it takes to have r in sight; the same object when it already is, so the view does not sway with every step. */
export function reveal(cam: Cam, r: Rect, pane: Size): Cam {
  const axis = (from: number, len: number, off: number, room: number) => {
    const at = from * cam.k + off;
    const long = len * cam.k;
    if (at < EDGE || long + 2 * EDGE > room) return EDGE - from * cam.k;
    return at + long > room - EDGE ? room - EDGE - long - from * cam.k : off;
  };
  const x = axis(r.x, r.w, cam.x, pane.w);
  const y = axis(r.y, r.h, cam.y, pane.h);
  return Math.abs(x - cam.x) < 1 && Math.abs(y - cam.y) < 1 ? cam : { x, y, k: cam.k };
}

/** The camera zoomed by a factor around a point of the pane, which stays where it is. */
export function zoomAt(cam: Cam, at: Spot, factor: number): Cam {
  const k = clamp(cam.k * factor, ZOOM.min, ZOOM.max);
  return { x: at.x - ((at.x - cam.x) * k) / cam.k, y: at.y - ((at.y - cam.y) * k) / cam.k, k };
}

/** The camera that shows all of rs at once, never closer than zoom 1. */
export function fitAll(rs: readonly Rect[], pane: Size): Cam {
  if (rs.length === 0) return { x: 0, y: 0, k: 1 };
  const x = Math.min(...rs.map((r) => r.x));
  const y = Math.min(...rs.map((r) => r.y));
  const w = Math.max(...rs.map((r) => r.x + r.w)) - x;
  const h = Math.max(...rs.map((r) => r.y + r.h)) - y;
  const k = clamp(Math.min((pane.w - 2 * EDGE) / w, (pane.h - 2 * EDGE) / h), ZOOM.min, 1);
  return { x: (pane.w - w * k) / 2 - x * k, y: (pane.h - h * k) / 2 - y * k, k };
}
