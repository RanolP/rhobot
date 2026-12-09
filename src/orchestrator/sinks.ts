import { appendFileSync, readFileSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { Event } from "./event.ts";

/** A built-in destination for incoming events: not an interface, nobody is reached through it. */
export type Sink = {
  readonly name: string;
  /** Shown to the router as this destination's criterion. */
  readonly describe: string;
  receive(event: Event): void | Promise<void>;
};

export const nullSink: Sink = {
  name: "Null",
  describe: "버리는 것이 도움이 되는 이벤트. 받은 이벤트는 버린다",
  receive() {},
};

/** Parks events for a human to handle later, one JSON line each. */
export function createUnspecified(file: string): Sink {
  return {
    name: "Unspecified",
    describe: "어디에 보낼지 모르는 이벤트. 나중에 사람이 개입해 처리한다",
    async receive(event) {
      await mkdir(dirname(file), { recursive: true });
      await appendFile(file, JSON.stringify({ receivedAt: new Date().toISOString(), event }) + "\n");
    },
  };
}

export type Parked = { receivedAt: string; event: Event };

/** The inbox: events parked in the file and not handled since. A later "handled" line removes an event; a later park of the same id puts it back. */
export function readUnspecified(file: string): Parked[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const open = new Map<string, Parked>();
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let record: { receivedAt?: string; event?: Event; handled?: string };
    try {
      record = JSON.parse(line);
    } catch {
      continue; // a torn write
    }
    if (typeof record.handled === "string") open.delete(record.handled);
    else if (record.event && typeof record.receivedAt === "string") {
      open.delete(record.event.id); // re-parked: it goes to the end
      open.set(record.event.id, { receivedAt: record.receivedAt, event: record.event });
    }
  }
  return [...open.values()];
}

/** Journals what a human did with a parked event; `to` is the destination it was sent to. */
export function markUnspecified(file: string, id: string, action: "send" | "drop", to?: string): void {
  appendFileSync(file, JSON.stringify({ handledAt: new Date().toISOString(), handled: id, action, ...(to === undefined ? {} : { to }) }) + "\n");
}
