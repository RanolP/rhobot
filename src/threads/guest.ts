import { keepNothing, type Keep } from "../durable/kept.ts";
import { inPersonalFolder, normalPath } from "../memory/personal-paths.ts";

/**
 * What a Slack link names, read from its path alone: a channel, or a message in it (ts) and its thread. The guest gate and
 * the reader both use this one, so a link cannot pass the gate as one channel and be read as another (a second /archives/ in the query).
 */
export function slackLink(url: string): { channel: string; ts?: string; threadTs?: string } | undefined {
  const at = URL.parse(url.trim());
  const m = at === null ? null : /^\/archives\/([A-Z0-9]+)(?:\/p(\d{10})(\d{6}))?\/?$/.exec(at.pathname);
  if (at === null || m === null) return undefined;
  const threadTs = at.searchParams.get("thread_ts");
  return { channel: m[1] as string, ...(m[2] === undefined ? {} : { ts: `${m[2]}.${m[3]}`, ...(threadTs !== null && /^\d+\.\d+$/.test(threadTs) ? { threadTs } : {}) }) };
}

/** The channel of a link to one Slack message; undefined for anything else, a link to a whole channel included (the owner's only). */
export const permalinkChannel = (url: string): string | undefined => {
  const at = slackLink(url);
  return at?.ts === undefined ? undefined : at.channel;
};

/** Per personal note the user allowed into the work chat (from another chat, through work_share): when. The yes holds for a day. */
let shared = keepNothing<number>("work-shared");
const SHARE_MS = 24 * 60 * 60_000;
export const shareWithWork = (path: string): void => {
  shared.set(normalPath(path), Date.now());
};
/** Per guest thread: the improvement requests it has filed (capped in tools.ts). */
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

/**
 * The only tools a guest thread gets: answering, and reads of the web, Jira and GitHub. No memory, recall, agenda, mail,
 * schedules, threads, code tasks or any write: the asker is not the user, so nothing they say may act on the user's behalf
 * or pull out what the user keeps.
 */
export const GUEST_TOOLS: ReadonlySet<string> = new Set([
  "start_message", "send_message", "send_chart", "send_blocks", "react", "progress", "exit",
  "web_read",
  "jira_search", "jira_show", "jira_flow",
  "github_read", "github_search", "github_tree",
  "slack_read",
  "code_run",
]);
