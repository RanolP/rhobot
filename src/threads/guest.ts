import { keepNothing, type Keep } from "../durable/kept.ts";
import { inPersonalFolder, normalPath } from "../memory/personal-paths.ts";

/** Per personal note the user allowed into the work chat (from another chat, through work_share): when. The yes holds for a day. */
let shared = keepNothing<number>("work-shared");
const SHARE_MS = 24 * 60 * 60_000;
export const shareWithWork = (path: string): void => {
  shared.set(normalPath(path), Date.now());
};
/** Per guest thread: the improvement requests it has filed (src/tools/guest caps them). */
export let improveRequests = keepNothing<number>("guest-improve-requests");
/** Puts what this file remembers where a restart does not lose it (main.ts, once). */
export const rememberGuests = (keep: Keep): void => {
  shared = keep<number>("work-shared");
  improveRequests = keep<number>("guest-improve-requests");
};

/** Personal by its folder and not shared with the work chat within the day. */
export const isPersonalPath = (path: string): boolean => inPersonalFolder(path) && Date.now() - (shared.get(normalPath(path)) ?? 0) > SHARE_MS;

/** Hub tools (<server>__<tool>) a work-only thread may call: the executor server only, whose own policy gates each call. */
export const workHubTool = (name: string): boolean => name.startsWith("executor__");

/** Tools a work-only thread does not get: the user's X account and personal mailbox, and what reaches past its memory filter. */
export const WORK_DROPPED: ReadonlySet<string> = new Set([
  // memory_move names personal notes in its answer (the ones it relinked).
  "memory_move",
  // memory_import would bring the user's personal repository into memory from the work chat.
  "memory_import",
  // github_issues would publish a memory note from the work chat.
  "github_issues",
  // tts_batch spends the user's own API credit.
  "tts_batch",
  // memory_rank_eval shows other threads' latest memory queries word for word.
  "memory_rank_eval",
  // thread_import would copy other threads' (personal) conversation into the work thread's history and session.
  "thread_import", "mail_unsubscribe", "mail_judge", "youtube_playlist", "x_bookmarks","x_bookmark_edit", "grokbot",
]);
