/**
 * Where things are on the work pane's canvas: the size and home of each window, and the camera over them. Pure geometry.
 * World units are pixels at zoom 1; a point p of the world is drawn at p * k + (x, y) of the pane.
 */
import { WORK_APPS, type WorkApp } from "./windows.ts";
import type { WorkLog } from "./work.ts";

export type Size = { w: number; h: number };
export type Spot = { x: number; y: number };
export type Rect = Spot & Size;
export type Cam = Spot & { k: number };

/** The panel's own screens as windows (app/apps.tsx draws them), by the name a channel declares for its own. The user opens them on any conversation's canvas; no tool use brings them. */
export const PAGE_IDS = ["bookmarks", "todo", "notes", "scrum", "news", "storybook", "followers", "projects"] as const;
export type Page = (typeof PAGE_IDS)[number];
export const isPage = (win: string | undefined): win is Page => (PAGE_IDS as readonly (string | undefined)[]).includes(win);
/** An app rhobot made in the conversation (a surface of show_ui with a window), by its surfaceId. */
export type AppWin = `ui:${string}`;
export const isApp = (win: unknown): win is AppWin => typeof win === "string" && /^ui:./.test(win);
/** What stands beside the chat for the user to work in, no matter what tools run: a screen of the panel, or an app. */
export type Sheet = Page | AppWin;
export const isSheet = (win: string | undefined): win is Sheet => isPage(win) || isApp(win);
/** A window on the canvas: one per kind of tool, the sheets, and the conversation's. */
export type Win = WorkApp | Sheet | "chat";
/** Windows the user took out of the dock (true) or put in it (false) by hand; it holds until they say something new (at: their last words then). */
export type ByHand = { at: string; out: Partial<Record<WorkApp, boolean>> };
/**
 * How the user left one desk: the windows they moved (with a size: stretched too), the ones they took out or put away, and the camera while they hold it (none: it follows the work).
 * pages: the sheets out, in the order they were opened; none said: a channel's own. They are kept by conversation, whose desks (its own, its coding tasks') all show them.
 * away: the apps the user put away; any other is out from when it is made. laid: the layout of rhobot's (its id) taken over last; what the user changed since stands against it.
 */
export type Desk = { spots: Partial<Record<Win, Spot & Partial<Size>>>; hand?: ByHand; cam?: Cam; pages?: Sheet[]; away?: AppWin[]; laid?: string };
const DESKS_MAX = 100;
const isSpot = (v: unknown): v is Spot => typeof v === "object" && v !== null && Number.isFinite((v as Spot).x) && Number.isFinite((v as Spot).y);

/** The desks a browser kept, by source id, least recently touched first; what does not read as a desk is left out. */
export function readDesks(raw: string | null): [string, Desk][] {
  try {
    const v = JSON.parse(raw ?? "[]") as unknown;
    return (Array.isArray(v) ? v : []).flatMap((e: unknown): [string, Desk][] => {
      if (!Array.isArray(e) || typeof e[0] !== "string" || typeof e[1] !== "object" || e[1] === null) return [];
      const { spots, hand, cam, pages, away, laid } = e[1] as { spots?: unknown; hand?: Partial<ByHand> | null; cam?: unknown; pages?: unknown; away?: unknown; laid?: unknown };
      return [[e[0], {
        spots: Object.fromEntries(Object.entries((spots ?? {}) as Record<string, Partial<Rect>>).filter(([, s]) => [s?.w, s?.h].every((n) => n === undefined || Number.isFinite(n)) && isSpot(s))) as Desk["spots"],
        ...(typeof hand?.at === "string" && typeof hand.out === "object" && hand.out !== null ? { hand: { at: hand.at, out: hand.out } } : {}),
        ...(isSpot(cam) && (cam as Cam).k >= ZOOM.min && (cam as Cam).k <= ZOOM.max ? { cam: cam as Cam } : {}),
        ...(Array.isArray(pages) ? { pages: [...new Set(pages.filter(isSheet))] } : {}),
        ...(Array.isArray(away) && away.some(isApp) ? { away: [...new Set(away.filter(isApp))] } : {}),
        ...(typeof laid === "string" ? { laid } : {}),
      }]];
    });
  } catch {
    return [];
  }
}

/** The desks with this one as it is now; one left just as it came takes no room. */
export function writeDesk(raw: string | null, id: string, desk: Desk): string {
  const others = readDesks(raw).filter(([k]) => k !== id);
  const touched = desk.cam !== undefined || desk.hand !== undefined || desk.pages !== undefined || desk.away !== undefined || desk.laid !== undefined || Object.keys(desk.spots).length > 0;
  return JSON.stringify([...others, ...(touched ? [[id, desk] as const] : [])].slice(-DESKS_MAX));
}

/** The sheets out beside a conversation: those the user has out (none said: own, a channel's screen), then its apps they did not put away. One whose app is gone goes with it. */
export function sheetsOut(desk: Pick<Desk, "pages" | "away">, own: readonly Page[], apps: readonly AppWin[]): readonly Sheet[] {
  const out = (desk.pages ?? own).filter((s) => !isApp(s) || apps.includes(s));
  return [...out, ...apps.filter((a) => !out.includes(a) && !desk.away?.includes(a))];
}

/** How many of the tools' windows come out by themselves. */
export const OUT_MAX = 6;
/**
 * The windows out on the canvas, and the one rhobot has its hand on: the last used of them. The others wait in the dock.
 * Out are those used since the user last asked for something (an event's turn, or words into a running one, start nothing new),
 * those they put somewhere themselves, and the last one used; what they took out or put away by hand goes before all of that.
 * Only the latest OUT_MAX used come out by themselves: the row of small ones has room for no more. Taking a tool out of the
 * toolbox is a step on the way to using it, and does not call for the big place while another window has it.
 */
export function outOfDock(log: Pick<WorkLog, "entries" | "heard"> | undefined, desk: Pick<Desk, "spots" | "hand">, tab = false): { out: ReadonlySet<WorkApp>; active: WorkApp | undefined } {
  const entries = log?.entries ?? [];
  const heard = log?.heard;
  const hand = desk.hand?.at === (heard?.id ?? "") ? desk.hand.out : {};
  const start = heard === undefined ? -1 : entries.findLastIndex((e) => e.kind === "turn" && Date.parse(e.at) <= Date.parse(heard.at));
  const theirs = new Set<WorkApp>();
  /** By when they were last used, the latest last. */
  const used = new Set<WorkApp>();
  let active: WorkApp | undefined;
  entries.forEach((e, i) => {
    if (e.kind !== "call" || hand[e.app] === false) return;
    if (active === undefined || e.use === undefined || e.use.op === "run") active = e.app;
    if (hand[e.app] || desk.spots[e.app] !== undefined) theirs.add(e.app);
    else if (i > start) {
      used.delete(e.app);
      used.add(e.app);
    }
  });
  if (active !== undefined && !theirs.has(active)) {
    used.delete(active);
    used.add(active);
  }
  const out = new Set([...theirs, ...[...used].slice(-OUT_MAX)]);
  // A page that is still open is in use.
  if (tab && hand.browser !== false) out.add("browser");
  return { out, active };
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

export const ZOOM = { min: 0.25, max: 2 };
/** How near the pane's edge a followed window may come. */
const EDGE = 14;
const GAP = 32;
/** Between a window in use and the small ones under it, and between those. */
const TILE_GAP = 16;

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

/** The column left of the chat, where rhobot keeps the tools' windows: with the chat it fits the pane's width (a pane too narrow for that: a little less than all of it), and it is as tall as is seen at once. */
const workColumn = (pane: Size): Size => ({
  w: Math.round(clamp(pane.w < CHAT_FULL ? pane.w * 0.8 : pane.w - chatWidth(pane) - GAP - 2 * EDGE, 300, 640)),
  h: Math.floor(clamp(pane.h - 2 * EDGE, 320, 900)),
});

/**
 * How rhobot has the tools' windows, by when they were last used: the first is the one in use and has the column, the others are made
 * small and stand in a row under it, the more recent nearer to the chat. So the work comes to where the user looks, not the view to it.
 */
function workRect(i: number, n: number, pane: Size): Rect {
  const { w, h } = workColumn(pane);
  const small = Math.floor(clamp(h * 0.26, 110, 200));
  if (i <= 0) return { x: 0, y: 0, w, h: n > 1 ? h - small - TILE_GAP : h };
  const each = Math.floor(clamp((w - (n - 2) * TILE_GAP) / (n - 1), 96, 312));
  return { x: w - i * each - (i - 1) * TILE_GAP, y: h - small, w: each, h: small };
}

/** The order to have them in now: as it was last arranged (was), without what is gone; what came since stands last, until it is brought up. */
export function inOrder(was: readonly WorkApp[], there: readonly WorkApp[]): readonly WorkApp[] {
  const kept = was.filter((a) => there.includes(a));
  return [...kept, ...there.filter((a) => !kept.includes(a))];
}
/** That order with one brought up to the column; the one that had it is the most recent of the small ones. */
export const broughtUp = (order: readonly WorkApp[], app: WorkApp): readonly WorkApp[] => (order[0] === app ? order : [app, ...order.filter((a) => a !== app)]);

/** A screen's size: what the chat leaves of the pane, so the two are read side by side (a pane too narrow for that: all of it). */
const pageSize = (pane: Size): Size => ({
  w: Math.round(pane.w < CHAT_FULL ? pane.w - 2 * EDGE : clamp(pane.w - chatWidth(pane) - GAP - 2 * EDGE, 360, 1100)),
  h: Math.floor(clamp(pane.h - 2 * EDGE, 320, 900)),
});

/** A sheet's size. An app is a few fields or a list, lost in a window as wide as a board's. */
const sheetSize = (win: Sheet, pane: Size): Size => {
  const page = pageSize(pane);
  return isApp(win) ? { w: Math.min(page.w, 520), h: Math.min(page.h, 640) } : page;
};

/** pages: the sheets out, in a row right of the chat. order: the tools' windows as rhobot has them (workRect), left of it. */
export function windowHome(win: Win, pane: Size, pages: readonly Sheet[] = [], order: readonly WorkApp[] = []): Rect {
  const { w, h } = workColumn(pane);
  const chat = chatWidth(pane);
  const beside = pane.w >= CHAT_FULL ? chat + GAP : 0;
  const room = (sheets: readonly Sheet[]) => sheets.reduce((sum, s) => sum + sheetSize(s, pane).w + GAP, 0);
  if (isSheet(win)) return { x: w + GAP + beside + room(pages.slice(0, Math.max(0, pages.indexOf(win)))), y: 0, ...sheetSize(win, pane) };
  if (win === "chat") return { x: w + GAP, y: 0, w: chat, h: Math.max(CHAT_MIN.h, Math.min(h, Math.floor(pane.h) - 2 * EDGE)) };
  return workRect(order.indexOf(win), order.length, pane);
}

/** The windows rhobot can place besides its apps. */
export const WIN_IDS = ["chat", ...PAGE_IDS, ...WORK_APPS] as const;
export const COLUMN_WIDTHS = ["narrow", "normal", "wide"] as const;
/** The windows kept in the dock until the user says otherwise: those of every day. All others are opened by name (app/work-find.tsx). */
const DOCK: readonly Win[] = ["chat", "todo", "bookmarks", "notes"];
/** The windows this browser keeps in the dock; an app is there beside its own conversation. */
export function readDock(raw: string | null): readonly Win[] {
  try {
    const v = JSON.parse(raw ?? "null") as unknown;
    return Array.isArray(v) ? [...WIN_IDS.filter((w) => v.includes(w)), ...v.filter(isApp)] : DOCK;
  } catch {
    return DOCK;
  }
}
/** The windows a few typed letters mean, by the name shown or the id. */
export function findWins<T extends { win: Win; name: string }>(all: readonly T[], typed: string): T[] {
  const q = typed.trim().toLowerCase();
  return all.filter((w) => w.name.toLowerCase().includes(q) || w.win.includes(q));
}
/** Windows one above the other. */
export type Column = { windows: Win[]; width?: (typeof COLUMN_WIDTHS)[number] };
/** How rhobot laid a conversation's windows out (arrange_windows), left to right. id: this time it did. */
export type Layout = { id: string; columns: Column[] };

/** What is wrong with these columns; undefined: nothing. */
export function columnsFault(columns: readonly Column[]): string | undefined {
  const all = columns.flatMap((c) => c.windows);
  if (new Set(all).size < all.length) return "a window stands in two places";
  if (columns.some((c) => c.windows.includes("chat") && c.windows.length > 1)) return "the chat has a column of its own";
  return undefined;
}

/** Where the columns put their windows. The chat does not move, so neither does what is read: they are set to its left and right (to the right, where they do not name it). */
function columnRects(columns: readonly Column[], pane: Size): Partial<Record<Win, Rect>> {
  const chat = windowHome("chat", pane);
  const full = pageSize(pane);
  const at = columns.findIndex((c) => c.windows.includes("chat"));
  const rects: Partial<Record<Win, Rect>> = {};
  const stand = (c: Column, x: (w: number) => number): number => {
    const usual = Math.max(...c.windows.map((win) => (isSheet(win) ? sheetSize(win, pane) : workColumn(pane)).w));
    const w = c.width === "narrow" ? Math.min(380, usual) : c.width === "wide" ? Math.round(clamp(pane.w - 2 * EDGE, usual, 1100)) : usual;
    const h = Math.max(CHAT_MIN.h, Math.floor((full.h - (c.windows.length - 1) * GAP) / c.windows.length));
    c.windows.forEach((win, i) => { rects[win] = { x: x(w), y: chat.y + i * (h + GAP), w, h }; });
    return w;
  };
  let left = chat.x - GAP;
  for (const c of columns.slice(0, Math.max(0, at)).reverse()) left -= stand(c, (w) => left - w) + GAP;
  let right = pane.w < CHAT_FULL ? chat.x : chat.x + chat.w + GAP;
  for (const c of columns.slice(at + 1)) right += stand(c, () => right) + GAP;
  return rects;
}

/** Where a window stands until the user moves it: where rhobot put it, else its home, made way for the ones rhobot put on that side. */
export function windowPlace(win: Win, pane: Size, pages: readonly Sheet[], columns: readonly Column[] = [], order: readonly WorkApp[] = []): Rect {
  const rects = columnRects(columns, pane);
  const own = rects[win];
  if (own) return own;
  const home = windowHome(win, pane, pages.filter((p) => rects[p] === undefined), order);
  if (win === "chat") return home;
  const chat = windowHome("chat", pane);
  const placed = Object.values(rects).filter((r) => r !== undefined);
  if (home.x < chat.x) return { ...home, x: home.x - Math.max(0, chat.x - Math.min(chat.x, ...placed.map((r) => r.x))) };
  const from = pane.w < CHAT_FULL ? chat.x : chat.x + chat.w + GAP;
  return { ...home, x: home.x + Math.max(0, Math.max(from, ...placed.filter((r) => r.x >= from).map((r) => r.x + r.w + GAP)) - from) };
}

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

/** Wheel events closer together than this (ms) are one scroll, the glide after the fingers lift included. */
const SCROLL_GAP = 150;
/**
 * Whose a scroll is, told at each of its wheel events: what it began on (undefined: the canvas) keeps it to its end. The canvas would
 * else stop at the first window its own movement brings under the pointer. find: what the pointer is on now; still: whether it is on that yet.
 */
export function scrollOwner<T>(): (at: number, find: () => T | undefined, still: (own: T) => boolean) => T | undefined {
  let own: T | undefined;
  let last = -Infinity;
  return (at, find, still) => {
    if (at - last > SCROLL_GAP || (own !== undefined && !still(own))) own = find();
    last = at;
    return own;
  };
}

/** The camera zoomed by a factor around a point of the pane, which stays where it is. */
export function zoomAt(cam: Cam, at: Spot, factor: number): Cam {
  const k = clamp(cam.k * factor, ZOOM.min, ZOOM.max);
  return { x: at.x - ((at.x - cam.x) * k) / cam.k, y: at.y - ((at.y - cam.y) * k) / cam.k, k };
}

/** The box around all of rs, of which there is at least one. */
const around = (rs: readonly Rect[]): Rect => {
  const x = Math.min(...rs.map((r) => r.x));
  const y = Math.min(...rs.map((r) => r.y));
  return { x, y, w: Math.max(...rs.map((r) => r.x + r.w)) - x, h: Math.max(...rs.map((r) => r.y + r.h)) - y };
};

/** How much of the desk stays in sight, however far it is pushed. */
const BRIM = 160;
/** A window showing less than this at the pane's edge is as good as gone. */
const SLIVER = 48;
/** The camera moved only as far as it takes to have some of r in sight, keep pixels each way (all of what is smaller); the same object while it is. */
function holdOn(cam: Cam, r: Rect, pane: Size, keep: number): Cam {
  const axis = (from: number, len: number, off: number, room: number) => {
    const some = Math.min(keep, len * cam.k, room);
    return clamp(off, some - (from + len) * cam.k, room - some - from * cam.k);
  };
  const x = axis(r.x, r.w, cam.x, pane.w);
  const y = axis(r.y, r.h, cam.y, pane.h);
  // Less than a pixel is rounding.
  return Math.abs(x - cam.x) < 1 && Math.abs(y - cam.y) < 1 ? cam : { x, y, k: cam.k };
}
/** The camera held back at the desk's edge, the box around what lies on it (rs), while the user pushes it. Between windows far apart it may cross bare canvas; atRest says where it stops. */
export const onDesk = (cam: Cam, rs: readonly Rect[], pane: Size): Cam => (rs.length === 0 || pane.w <= 0 || pane.h <= 0 ? cam : holdOn(cam, around(rs), pane, BRIM));
/** Where a pushed camera comes to rest: where it is while anything is in sight, else at whatever is nearest. So the way over to a far window is free, but no push ends on bare canvas. */
export function atRest(cam: Cam, rs: readonly Rect[], pane: Size): Cam {
  if (rs.length === 0 || pane.w <= 0 || pane.h <= 0 || rs.some((r) => holdOn(cam, r, pane, SLIVER) === cam)) return cam;
  const far = (c: Cam) => Math.hypot(c.x - cam.x, c.y - cam.y);
  return rs.map((r) => holdOn(cam, r, pane, BRIM)).reduce((a, b) => (far(b) < far(a) ? b : a));
}

/** The camera that shows all of rs at once, never closer than zoom 1. */
export function fitAll(rs: readonly Rect[], pane: Size): Cam {
  if (rs.length === 0) return { x: 0, y: 0, k: 1 };
  const { x, y, w, h } = around(rs);
  const k = clamp(Math.min((pane.w - 2 * EDGE) / w, (pane.h - 2 * EDGE) / h), ZOOM.min, 1);
  return { x: (pane.w - w * k) / 2 - x * k, y: (pane.h - h * k) / 2 - y * k, k };
}
