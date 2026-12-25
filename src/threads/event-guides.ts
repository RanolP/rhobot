import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { shippedPrompt } from "../config/prompts.ts";

/** One section of config/event-guides.md. id: a hash of the body, so an edited guide counts as unseen. */
export type EventGuide = { id: string; keys: string[]; body: string };

export function parseGuides(text: string): EventGuide[] {
  return text.split(/^## /m).slice(1).map((section) => {
    const [head = "", ...rest] = section.split("\n");
    const body = rest.join("\n").trim();
    return { id: createHash("sha1").update(body).digest("hex").slice(0, 8), keys: head.trim().split(/\s+/), body };
  });
}

let current: { file: string; guides: EventGuide[] } | undefined;
/** The guides of the live release, read once per release. */
function currentGuides(): readonly EventGuide[] {
  const file = shippedPrompt("event-guides.md");
  if (current?.file !== file) current = { file, guides: parseGuides(readFileSync(file, "utf8")) };
  return current.guides;
}
// At start too: a missing file fails the probe instead of a turn.
currentGuides();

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
export function eventGuides(event: Guided, seen: Set<string>, guides: readonly EventGuide[] = currentGuides()): string {
  const keys = new Set(keysOf(event));
  const due = guides.filter((g) => !seen.has(g.id) && g.keys.some((k) => keys.has(k)));
  for (const g of due) seen.add(g.id);
  return due.length === 0 ? "" : `\n\n[이벤트 지침]\n${due.map((g) => g.body).join("\n\n")}\n[/이벤트 지침]`;
}
