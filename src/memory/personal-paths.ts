// Which notes are personal by their path. A file of its own: the memory store needs only this of what a guest or a work-only
// thread may do (src/threads/guest.ts), and nearly every check of the memory reads the store.

/**
 * Memory a work-only thread cannot read: money, mail, taste, crowdfunding, hobbies, the user's private notes. Technical
 * research, news, skills, work domain notes and how the user likes to work stay shared.
 */
export const PERSONAL_PREFIXES: readonly string[] = [
  "personal/", "finance/", "mail/", "taste/", "tumblbug/", "kickstarter/", "hobby/", "games/", "gear/", "bookmarks/", "drive/",
  "private/", "calendar/", "stats/", "stickers/", "notes/human-details", "notes/shopping", "notes/x-bookmarks", "notes/google-drive",
  // Where bookmarks x_bookmarks (classify) flags as adult are kept apart from the shared wiki.
  "wiki/.haccess/",
];

// Lower case: the disk opens Finance/x.md as finance/x.md, so the prefixes must match it too.
export const normalPath = (path: string): string => path.trim().replace(/^\.?\/+/, "").toLowerCase();

/** Under a personal prefix, whatever was shared: what a move must keep, since the path alone protects a note. */
export const inPersonalFolder = (path: string): boolean => PERSONAL_PREFIXES.some((prefix) => normalPath(path).startsWith(prefix));
