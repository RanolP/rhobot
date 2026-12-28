/** The arithmetic of pulling the side drawer (drawer.tsx), apart from the page. x: how much of it is out, 0 (away) to its width (out). */

/** What a finger that moved this far from where it came down is doing; undefined: too little to tell. A pull is sideways, and rightwards on a drawer that is away. */
export function intent(dx: number, dy: number, open: boolean): "pull" | "other" | undefined {
  if (Math.hypot(dx, dy) < 4) return undefined;
  return Math.abs(dx) > Math.abs(dy) * 1.2 && (open || dx > 0) ? "pull" : "other";
}

/** How much of the drawer is out under a finger that has moved dx. */
export const pulled = (dx: number, open: boolean, width: number): number => Math.min(width, Math.max(0, (open ? width : 0) + dx));

/** Whether a drawer let go of at x stays out: a flick (px/ms) decides by its direction, otherwise the nearer side does. */
export const staysOut = (x: number, width: number, speed: number): boolean => (Math.abs(speed) > 0.35 ? speed > 0 : x > width / 2);
