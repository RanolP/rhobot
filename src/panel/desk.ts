/**
 * Where things are on the work pane's canvas: the size and home of each window, and the camera over them. Pure geometry.
 * World units are pixels at zoom 1; a point p of the world is drawn at p * k + (x, y) of the pane.
 */
import type { WorkApp } from "./work.ts";

export type Size = { w: number; h: number };
export type Spot = { x: number; y: number };
export type Rect = Spot & Size;
export type Cam = Spot & { k: number };

/** A window on the canvas: one per kind of tool, and the conversation's. */
export type Win = WorkApp | "chat";
/** How the user left one desk: the windows they moved (with a size: stretched too), and the camera while they hold it (none: it follows the work). */
export type Desk = { spots: Partial<Record<Win, Spot & Partial<Size>>>; cam?: Cam };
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
        spots: Object.fromEntries(Object.entries((spots ?? {}) as Record<string, Partial<Rect>>).filter(([, s]) => [s?.w, s?.h].every((n) => n === undefined || Number.isFinite(n)) && isSpot(s))),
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

const CHAT_MIN: Size = { w: 320, h: 260 };
/** A stage narrower than this has no room for two things side by side: there the chat is no window but takes all of it. */
export const CHAT_FULL = 640;
const chatWidth = (pane: Size) => Math.round(clamp(pane.w * 0.4, CHAT_MIN.w, 480));

/** r with the edges named in edge ("n", "se") dragged by d; the opposite ones stay where they are. */
export function stretch(r: Rect, edge: string, d: Spot): Rect {
  const w = Math.max(CHAT_MIN.w, r.w + (edge.includes("e") ? d.x : edge.includes("w") ? -d.x : 0));
  const h = Math.max(CHAT_MIN.h, r.h + (edge.includes("s") ? d.y : edge.includes("n") ? -d.y : 0));
  return { x: edge.includes("w") ? r.x + r.w - w : r.x, y: edge.includes("n") ? r.y + r.h - h : r.y, w, h };
}

/** Room kept above a window for rhobot, who sits on its top edge. */
export const SEAT = 76;
export const ZOOM = { min: 0.25, max: 2 };
/** How near the pane's edge a followed window may come. */
const EDGE = 14;
const GAP = 32;

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

/**
 * Column, row, and a nudge off the grid: windows someone put down, not tiles. The two used most share a column, so both stay in sight.
 * The chat stands between columns 0 and 1, next to the windows used most.
 */
const HOME: Record<WorkApp, readonly [number, number, number, number]> = {
  editor: [0, 0, 0, 0],
  terminal: [0, 1, 22, 0],
  browser: [1, 0, 0, 10],
  web: [-1, 0, 0, 14],
  memory: [2, 0, 0, 0],
  tools: [-1, 1, -18, 8],
};

/** A window's size on a pane this big: one column and the chat fit its width (a pane too narrow for that: a little less than all of it, so the ones beside it show), and two rows (with their seats) its height. */
function windowSize(app: WorkApp, pane: Size): Size {
  const w = Math.round(clamp(pane.w < CHAT_FULL ? pane.w * 0.8 : pane.w - chatWidth(pane) - GAP - 2 * EDGE, 300, 640));
  const h = Math.floor(clamp((pane.h - 2 * SEAT - 2 * EDGE) / 2, 200, 380));
  // A browser is as tall as its page (1280×800) and a few steps under it need.
  // The memory's documents get the same height to be read in, and so do the toolbox's folders.
  return { w, h: app === "browser" || app === "memory" || app === "tools" ? Math.round(clamp(w * 0.625 + 200, h, 2 * h + SEAT)) : h };
}

export function windowHome(win: Win, pane: Size): Rect {
  const { w, h } = windowSize("terminal", pane);
  const chat = chatWidth(pane);
  // As tall as the two rows beside it with their seats (nobody sits on the chat), but never more than is seen at once.
  if (win === "chat") return { x: w + GAP, y: -SEAT, w: chat, h: Math.max(CHAT_MIN.h, Math.min(2 * (h + SEAT), Math.floor(pane.h) - 2 * EDGE)) };
  const [col, row, dx, dy] = HOME[win];
  const past = col > 0 && pane.w >= CHAT_FULL ? chat + GAP : 0;
  return { x: col * (w + GAP) + past + dx, y: row * (h + SEAT) + dy, ...windowSize(win, pane) };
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

/** The camera moved to have both in sight, or where they do not fit together, last and as much of first as goes with it; the same object when that is what it shows. */
export function revealBoth(cam: Cam, first: Rect, last: Rect, pane: Size): Cam {
  const to = reveal(reveal(cam, first, pane), last, pane);
  return Math.abs(to.x - cam.x) < 1 && Math.abs(to.y - cam.y) < 1 ? cam : to;
}

/** Below this zoom words are too small to read: windows are then only things to pick from. */
export const LEGIBLE = 0.5;
/** Whether something small on the canvas (rhobot and its bubble) can be seen and read where the camera is: most of it, both ways. */
export function inSight(r: Rect, cam: Cam, stage: Size): boolean {
  const most = (from: number, len: number, off: number, room: number) => Math.min((from + len) * cam.k + off, room) - Math.max(from * cam.k + off, 0) >= 0.7 * Math.min(len * cam.k, room);
  return cam.k >= LEGIBLE && most(r.x, r.w, cam.x, stage.w) && most(r.y, r.h, cam.y, stage.h);
}
/** Whether the chat can be read where the camera has it: most of its width, and its foot, where the last words and the open questions are. */
export function chatInSight(r: Rect, cam: Cam, stage: Size): boolean {
  const [left, w] = [r.x * cam.k + cam.x, r.w * cam.k];
  const foot = (r.y + r.h) * cam.k + cam.y;
  return cam.k >= LEGIBLE && Math.min(left + w, stage.w) - Math.max(left, 0) >= 0.7 * Math.min(w, stage.w) && foot <= stage.h + 1 && foot >= CHAT_MIN.h * cam.k;
}
/** The camera moved to where chatInSight holds; of a chat taller than the stage it shows the foot. */
export function revealChat(cam: Cam, r: Rect, stage: Size): Cam {
  const to = reveal(cam.k < LEGIBLE ? center(r, stage) : cam, r, stage);
  const under = (r.y + r.h) * to.k + to.y - (stage.h - EDGE);
  return under > 0 ? { ...to, y: to.y - under } : to;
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
