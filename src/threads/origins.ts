// Who a Slack thread speaks with, told from its address. A file of its own: the orchestrator, the panel and the threads need
// only this of what a guest may do (guest.ts).
import type { InterfaceRef } from "../orchestrator/event.ts";

/** The Slack interface's name (src/interfaces/slack.ts). */
export const SLACK = "Slack";

/**
 * A guest thread: someone other than the user asked (a Slack mention in a channel, by anyone, the user included, since the
 * answer is read by the whole channel). Its address starts with "guest:".
 */
export const isGuestOrigin = (origin: InterfaceRef | undefined): boolean =>
  origin?.interface === SLACK && typeof origin.address === "string" && (origin.address.startsWith("guest:") || origin.address.startsWith("code:"));

/** A Slack code channel (address "code:<channel>"): one lasting guest thread per channel, as read-only as any guest. */
export const isCodeOrigin = (origin: InterfaceRef | undefined): boolean =>
  origin?.interface === SLACK && typeof origin.address === "string" && origin.address.startsWith("code:");

/**
 * A work-only thread: the user's own DM with the bot in the company Slack (address "dm:"). It is the user speaking, so it
 * keeps the full prompt and tools, but the log lives in the company's workspace: personal memory stays out of it.
 */
export const isWorkOrigin = (origin: InterfaceRef | undefined): boolean =>
  origin?.interface === SLACK && typeof origin.address === "string" && origin.address.startsWith("dm:");
