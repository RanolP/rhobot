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

/**
 * The chat window as the user left it (one for every desk). It floats over the canvas in the pane's own pixels, so it stays
 * readable and in sight while the canvas moves and zooms under it. open: undefined until they first open or close it.
 */
export type ChatWindow = { open?: boolean; at?: Rect };
export function readChat(raw: string | null): ChatWindow {
  try {
    const { open, at } = (JSON.parse(raw ?? "{}") ?? {}) as { open?: unknown; at?: unknown };
    const { w, h } = (at ?? {}) as Partial<Size>;
    return { ...(typeof open === "boolean" ? { open } : {}), ...(isSpot(at) && Number.isFinite(w) && Number.isFinite(h) ? { at: at as Rect } : {}) };
  } catch {
    return {};
  }
}
const CHAT_MIN: Size = { w: 320, h: 260 };
/** A stage narrower than this has no room for two things side by side: the chat takes all of it. */
export const CHAT_FULL = 640;
/** Where the chat window is on a stage this big: where it was left, kept inside; at first along the right side. */
export function chatRect(at: Rect | undefined, stage: Size): Rect {
  if (stage.w < CHAT_FULL) return { x: 0, y: 0, ...stage };
  const w = Math.min(at?.w ?? Math.round(clamp(stage.w * 0.4, 360, 480)), stage.w);
  const h = Math.min(at?.h ?? stage.h - 2 * EDGE, stage.h);
  return { x: clamp(at?.x ?? stage.w - w - EDGE, 0, stage.w - w), y: clamp(at?.y ?? EDGE, 0, stage.h - h), w, h };
}
/** r with the edges named in edge ("n", "se") dragged by d; the opposite ones stay where they are. */
export function stretch(r: Rect, edge: string, d: Spot, stage: Size): Rect {
  const [right, bottom] = [r.x + r.w, r.y + r.h];
  const x = edge.includes("w") ? clamp(r.x + d.x, 0, right - CHAT_MIN.w) : r.x;
  const y = edge.includes("n") ? clamp(r.y + d.y, 0, bottom - CHAT_MIN.h) : r.y;
  return {
    x,
    y,
    w: (edge.includes("e") ? clamp(right + d.x, x + CHAT_MIN.w, stage.w) : right) - x,
    h: (edge.includes("s") ? clamp(bottom + d.y, y + CHAT_MIN.h, stage.h) : bottom) - y,
  };
}
/** The strip of the stage the camera works in: the wider side beside the chat window, or all of it when neither side holds a window. */
export function beside(chat: Rect | undefined, stage: Size): { x: number; w: number } {
  if (chat === undefined) return { x: 0, w: stage.w };
  const right = stage.w - chat.x - chat.w;
  const side = right > chat.x ? { x: chat.x + chat.w, w: right } : { x: 0, w: chat.x };
  return side.w < 320 ? { x: 0, w: stage.w } : side;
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
