/**
 * The one definition of "the owner speaks in a chat". Every place that treats the user's own message differently (never
 * parked, main-session reply, owes a reply, user activity) reads this set: separate copies drifted apart before, and a new
 * chat interface reached some of them but not others (its messages were not seen as user turns).
 */
export const OWNER_CHAT: ReadonlySet<string> = new Set(["telegram.message", "webchat.message", "discord.message", "slack.message"]);

/** A moment as the models that talk with the owner read it: "2026-01-02 17:37 KST". They have no clock of their own. */
export const chatClock = (at: number | string): string => `${new Date(at).toLocaleString("sv-SE", { timeZone: "Asia/Seoul", dateStyle: "short", timeStyle: "short" })} KST`;
