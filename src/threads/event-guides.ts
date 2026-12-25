import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

/** One section of config/event-guides.md. id: a hash of the body, so an edited guide counts as unseen. */
export type EventGuide = { id: string; keys: string[]; body: string };

export function parseGuides(text: string): EventGuide[] {
  return text.split(/^## /m).slice(1).map((section) => {
    const [head = "", ...rest] = section.split("\n");
    const body = rest.join("\n").trim();
    return { id: createHash("sha1").update(body).digest("hex").slice(0, 8), keys: head.trim().split(/\s+/), body };
  });
}

/** Read at start, not per event: the file changes only with a deploy, and a missing one fails the probe instead of a turn. */
export const EVENT_GUIDES_TEXT = readFileSync(new URL("../../config/event-guides.md", import.meta.url), "utf8");
const GUIDES = parseGuides(EVENT_GUIDES_TEXT);

type Guided = { type: string; payload?: unknown };

/** The keys an event answers to: its type and type+field per payload field; a batch answers to its members' keys. */
function keysOf(event: Guided): string[] {
  const payload = typeof event.payload === "object" && event.payload !== null ? (event.payload as Record<string, unknown>) : {};
  const members = event.type === "batch" && Array.isArray(payload["events"]) ? (payload["events"] as Guided[]) : [];
  return [event.type, ...Object.keys(payload).filter((k) => payload[k] !== undefined).map((k) => `${event.type}+${k}`), ...members.flatMap(keysOf)];
}

/**
 * The guides of an event that the session has not been given yet, as text to put after the event ("" for none). They sit here
 * instead of in the system prompt, which every session pays for on every call. seen gets the ids of what was handed out.
 */
export function eventGuides(event: Guided, seen: Set<string>, guides: readonly EventGuide[] = GUIDES): string {
  const keys = new Set(keysOf(event));
  const due = guides.filter((g) => !seen.has(g.id) && g.keys.some((k) => keys.has(k)));
  for (const g of due) seen.add(g.id);
  return due.length === 0 ? "" : `\n\n[이벤트 지침]\n${due.map((g) => g.body).join("\n\n")}\n[/이벤트 지침]`;
}
