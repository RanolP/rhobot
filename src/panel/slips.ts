/**
 * Slips: what the user puts on the canvas themselves, apart from the windows. A thought written there, or a piece taken out of a window
 * with the way back to it. They belong to one conversation's canvas, or lie on the shelf at its left edge, which is the same beside every
 * conversation: what is taken out lands there, and what is to go to another conversation is carried on it.
 */
import { isSheet, WIN_IDS, type Win } from "./window-list.ts";

/** Where a piece was taken from: the window (and in the chat the message, ev) of a conversation. name: what that window is called. */
export type SlipFrom = { win: Win; thread: string; ev?: string; name: string };
/** thread: whose canvas it is on, at x, y of it; SHELF: none's. image: an address of this panel's; one the browser hands over comes as a data: URL. */
export type Slip = { id: string; thread: string; x: number; y: number; text: string; link?: string; image?: string; from?: SlipFrom; at: string };

export const SHELF = "";
/** A chat not begun yet; its slips go with it to the thread its first message starts. */
export const NEW_CHAT = "new";
export const SLIP_TEXT = 4000;
/** The images this panel serves of a conversation's: the only addresses a slip may show. */
export const ownImage = (path: string): boolean => /^\/api\/threads\/[A-Za-z0-9_-]+\/(?:image|shot)\?[\w=&%.:-]*$/.test(path);

/** What a browser sent, if it is a slip. An image still to be saved is left as it came. */
export function slipOf(v: unknown): Slip | undefined {
  const s = (typeof v === "object" && v !== null ? v : {}) as Partial<Record<keyof Slip, unknown>>;
  if (typeof s.id !== "string" || !/^[\w-]{8,64}$/.test(s.id) || typeof s.thread !== "string" || !/^[\w-]{0,64}$/.test(s.thread)) return undefined;
  if (!Number.isFinite(s.x) || !Number.isFinite(s.y) || typeof s.text !== "string" || typeof s.at !== "string" || Number.isNaN(Date.parse(s.at))) return undefined;
  const link = typeof s.link === "string" && /^https?:\/\//.test(s.link) ? s.link.slice(0, 2000) : undefined;
  const image = typeof s.image === "string" ? s.image : undefined;
  const f = s.from as Partial<Record<keyof SlipFrom, unknown>> | undefined;
  const win = typeof f?.win === "string" && ((WIN_IDS as readonly string[]).includes(f.win) || isSheet(f.win)) ? (f.win as Win) : undefined;
  const from = win !== undefined && typeof f?.thread === "string" && typeof f.name === "string"
    ? { win, thread: f.thread.slice(0, 64), name: f.name.slice(0, 80), ...(typeof f.ev === "string" ? { ev: f.ev.slice(0, 200) } : {}) }
    : undefined;
  return { id: s.id, thread: s.thread, x: s.x as number, y: s.y as number, text: s.text.slice(0, SLIP_TEXT), at: s.at, ...(link === undefined ? {} : { link }), ...(image === undefined ? {} : { image }), ...(from === undefined ? {} : { from }) };
}

/** One thing the user did to a slip: how it was before (none: it was made then) and after (none: thrown away). */
export type SlipStep = { was?: Slip; is?: Slip };
export const SLIP_STEPS = 100;
/**
 * Takes the last step back that shows in this conversation, its canvas or the shelf: one done elsewhere waits until the user is there again.
 * Of one slip the steps come back in order, so a step is passed over only together with the earlier ones of that slip.
 */
export function stepBack(steps: readonly SlipStep[], here: string): { step: SlipStep; rest: readonly SlipStep[] } | undefined {
  const passed = new Set<string | undefined>();
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i] as SlipStep;
    const id = (step.is ?? step.was)?.id;
    // Where the slip is now; one thrown away was here if it was thrown away here.
    const at = (step.is ?? step.was)?.thread;
    if (!passed.has(id) && (at === here || at === SHELF)) return { step, rest: steps.toSpliced(i, 1) };
    passed.add(id);
  }
  return undefined;
}
/** Without the slips that were on a new chat's canvas: they have gone to the thread it started, and what was done to them before would fetch them back out of it. */
export function begun(steps: readonly SlipStep[]): readonly SlipStep[] {
  const gone = new Set(steps.flatMap(({ was, is }) => [was, is]).filter((s) => s?.thread === NEW_CHAT).map((s) => s?.id));
  return steps.filter((x) => !gone.has((x.is ?? x.was)?.id));
}

/** A slip as it is quoted in a message: where it is from, its words, its link. */
export const slipQuote = (s: Slip): string => [`${s.from === undefined ? "" : `[${s.from.name}] `}${s.text}`, s.link !== undefined && s.link !== s.text ? s.link : ""].filter((l) => l !== "").join("\n");
