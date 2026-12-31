// The JSONL journals as files, for the ledger that reads them into the store and for the two commands beside it: one compares
// the store with them (scripts/store-compare.ts), the other writes them anew from it (scripts/store-export.ts). Goes with the journals (#6).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Mirror, STORE_DB, type DeliveryState, type EventState } from "../core/index.ts";
import { isoWeek, JsonlFile, type DeliveryRecord, type EventRecord } from "../durable/journal.ts";
import type { Event } from "./event.ts";

type JournalFile = { path: string; size: number };

/** The files of a folder of journals and of its archive, by name, an archived one before the one still written. */
function journalFiles(dataDir: string, kind: "events" | "deliveries"): JournalFile[] {
  return [`archive/${kind}`, kind]
    .flatMap((dir) => (existsSync(join(dataDir, dir)) ? readdirSync(join(dataDir, dir)).filter((name) => name.endsWith(".jsonl")).map((name) => ({ dir, name })) : []))
    .sort((a, b) => (a.name === b.name ? 0 : a.name < b.name ? -1 : 1))
    .map(({ dir, name }) => ({ path: `${dir}/${name}`, size: statSync(join(dataDir, dir, name)).size }));
}

/** What a week file says of each event in it, and the ids it drops that came in an earlier week. It stands alone: what was open at its start was written into it again. */
export function weekStates(file: string, warn: (message: string) => void): { events: Map<string, EventState>; dropped: Set<string> } {
  const events = new Map<string, EventState>();
  const dropped = new Set<string>();
  for (const record of new JsonlFile(file).read(warn) as Partial<EventRecord>[]) {
    if (record.kind === "event" && record.event) events.set(record.event.id, { body: JSON.stringify(record.event) });
    else if (record.kind === "routed" && record.id !== undefined && record.destination !== undefined) {
      const event = events.get(record.id);
      if (event) event.dest = record.destination;
    } else if (record.kind === "dropped" && record.id !== undefined) {
      const event = events.get(record.id);
      if (event) event.ended = { by: "drop", id: record.id };
      else dropped.add(record.id);
    } else if (record.kind === "released" && record.event) {
      for (const id of record.ids ?? []) {
        const event = events.get(id);
        if (event) event.ended = { by: "batch", id: record.event.id };
      }
      events.set(record.event.id, { body: JSON.stringify(record.event) });
    }
  }
  return { events, dropped };
}

/** What a destination's journal file says of each event sent there. */
export function deliveryStates(file: string, warn: (message: string) => void): Map<string, DeliveryState> {
  const states = new Map<string, DeliveryState>();
  for (const record of new JsonlFile(file).read(warn) as Partial<DeliveryRecord>[]) {
    if ((record.kind !== "attempt" && record.kind !== "done") || record.id === undefined) continue;
    const state = states.get(record.id) ?? { attempts: 0, done: false };
    if (record.kind === "done") state.done = true;
    else state.attempts++;
    states.set(record.id, state);
  }
  return states;
}

/** Every journal file of a data directory: week files oldest first, and each destination's with its name. */
export function journalsOf(dataDir: string): { weeks: JournalFile[]; deliveries: (JournalFile & { dest: string })[] } {
  const destOf = (path: string) => decodeURIComponent(path.slice(path.lastIndexOf("/") + 1, -".jsonl".length));
  return { weeks: journalFiles(dataDir, "events"), deliveries: journalFiles(dataDir, "deliveries").map((file) => ({ ...file, dest: destOf(file.path) })) };
}

/** What two files of one destination say of an event together. */
export const merged = (had: DeliveryState | undefined, more: DeliveryState): DeliveryState => (had === undefined ? more : { attempts: had.attempts + more.attempts, done: had.done || more.done });

/** Ways an event or a delivery can differ, each with the ids that do. */
type Differences = Record<"notInStore" | "onlyInStore" | "body" | "destination" | "open" | "delivery" | "attempts", string[]>;
type Look = { journals: { files: number; bytes: number; tornLines: number; events: number; open: number; deliveries: number }; store?: { events: number; open: number; deliveries: number }; differences?: Differences };

const digest = (text: string) => createHash("sha256").update(text).digest("base64");

/** One look at both. The journals are written first and read first here, so of what comes in meanwhile the store may have more. */
function look(dataDir: string): Look {
  const { weeks, deliveries: files } = journalsOf(dataDir);
  let tornLines = 0;
  const warn = () => void tornLines++;
  const deliveries = new Map<string, DeliveryState & { id: string }>();
  for (const { path, dest } of files) {
    for (const [id, state] of deliveryStates(join(dataDir, path), warn)) deliveries.set(`${dest}/${id}`, { id, ...merged(deliveries.get(`${dest}/${id}`), state) });
  }
  const events = new Map<string, { body: string; dest: string | undefined; open: boolean }>();
  weeks.forEach(({ path }, i) => {
    // What is open is written into each new week: an event only an older one has is over (catchUp).
    for (const [id, { body, dest, ended }] of weekStates(join(dataDir, path), warn).events) {
      events.set(id, { body: digest(body), dest, open: i === weeks.length - 1 && ended === undefined && (dest === undefined || deliveries.get(`${dest}/${id}`)?.done !== true) });
    }
  });
  const journals = { files: weeks.length + files.length, bytes: [...weeks, ...files].reduce((sum, { size }) => sum + size, 0), tornLines, events: events.size, open: [...events.values()].filter(({ open }) => open).length, deliveries: deliveries.size };
  const mirror = Mirror.reading(join(dataDir, STORE_DB));
  if (mirror === undefined) return { journals };
  try {
    const differences: Differences = { notInStore: [], onlyInStore: [], body: [], destination: [], open: [], delivery: [], attempts: [] };
    const store = { events: 0, open: 0, deliveries: 0 };
    for (const { id, body, dest, done } of mirror.events()) {
      store.events++;
      if (!done) store.open++;
      const other = events.get(id);
      events.delete(id);
      if (other === undefined) {
        differences.onlyInStore.push(id);
        continue;
      }
      if (other.body !== digest(body)) differences.body.push(id);
      if (other.dest !== dest) differences.destination.push(id);
      if (other.open === done) differences.open.push(id);
    }
    differences.notInStore.push(...events.keys());
    for (const { dest, id, attempts, done } of mirror.calls()) {
      store.deliveries++;
      const other = deliveries.get(`${dest}/${id}`);
      deliveries.delete(`${dest}/${id}`);
      if (other?.done !== done) differences.delivery.push(id);
      else if (other.attempts !== attempts) differences.attempts.push(id);
    }
    differences.delivery.push(...[...deliveries.values()].map(({ id }) => id));
    return { journals, store, differences };
  } finally {
    mirror.close();
  }
}

/** How many ids each difference is shown with. */
const SHOWN = 20;
export type Comparison = { same: boolean; journals: Look["journals"]; store: Look["store"]; differences: Partial<Record<keyof Differences, { count: number; ids: string[] }>> };

/** Compares the store with the journals: counts and event ids only. What differs in one look is looked at again, since rhobot may have been between its two writes. */
export async function compare(dataDir: string, againAfterMs = 1_000): Promise<Comparison> {
  const first = look(dataDir);
  if (first.differences === undefined) return { same: false, journals: first.journals, store: undefined, differences: {} };
  const differing = (at: Look) => Object.entries(at.differences ?? {}).filter(([, ids]) => ids.length > 0) as [keyof Differences, string[]][];
  if (differing(first).length === 0) return { same: true, journals: first.journals, store: first.store, differences: {} };
  await new Promise((resolve) => setTimeout(resolve, againAfterMs));
  const second = look(dataDir);
  const both = differing(second).flatMap(([way, ids]) => {
    const before = new Set(first.differences?.[way]);
    const still = ids.filter((id) => before.has(id));
    return still.length === 0 ? [] : [[way, { count: still.length, ids: still.slice(0, SHOWN) }] as const];
  });
  return { same: both.length === 0, journals: second.journals, store: second.store, differences: Object.fromEntries(both) };
}

/** Writes the store as journals into an empty folder: what is open in this week's file, the rest in the archive by the week it came. Returns the counts. */
export function exportJournals(dataDir: string, to: string, now: number = Date.now()): { events: number; open: number; deliveries: number } {
  if (existsSync(to) && readdirSync(to).length > 0) throw new Error(`${to} is not empty`);
  const mirror = Mirror.reading(join(dataDir, STORE_DB));
  if (mirror === undefined) throw new Error(`no store in ${dataDir}`);
  const lines = new Map<string, string[]>();
  const add = (path: string, record: EventRecord | DeliveryRecord) => {
    const file = lines.get(path) ?? [];
    file.push(`${JSON.stringify(record)}\n`);
    lines.set(path, file);
  };
  const counts = { events: 0, open: 0, deliveries: 0 };
  try {
    const thisWeek = isoWeek(now);
    const batches = new Map<string, string[]>();
    const destFile = (dest: string) => {
      // As archive() leaves it: the journal of a thread that ended is in the archive.
      const ended = dest.startsWith("thread:") && !existsSync(join(dataDir, "threads", `${dest.slice("thread:".length)}.jsonl`));
      return `${ended ? "archive/" : ""}deliveries/${encodeURIComponent(dest).replace(/^\./, "%2E")}.jsonl`;
    };
    for (const { id, body, dest, ended, done } of mirror.events()) {
      const event = JSON.parse(body) as Event;
      const came = Date.parse(event.createdAt);
      const week = done && !Number.isNaN(came) && isoWeek(came) < thisWeek ? isoWeek(came) : thisWeek;
      const file = `${week < thisWeek ? "archive/" : ""}events/${week}.jsonl`;
      const members = batches.get(id);
      add(file, members === undefined ? { kind: "event", event } : { kind: "released", ids: members, event });
      if (dest !== undefined) add(file, { kind: "routed", id, destination: dest });
      if (ended?.by === "drop") add(file, { kind: "dropped", id });
      if (ended?.by === "batch") batches.set(ended.id, [...(batches.get(ended.id) ?? []), id]);
      if (!done && dest !== undefined) for (const childId of mirror.children(id)) add(destFile(dest), { kind: "emitted", parentId: id, childId });
      counts.events++;
      if (!done) counts.open++;
    }
    for (const { dest, id, attempts, done } of mirror.calls()) {
      for (let n = 0; n < attempts; n++) add(destFile(dest), { kind: "attempt", id });
      if (done) add(destFile(dest), { kind: "done", id });
      counts.deliveries++;
    }
  } finally {
    mirror.close();
  }
  for (const [path, records] of lines) {
    mkdirSync(dirname(join(to, path)), { recursive: true, mode: 0o700 });
    writeFileSync(join(to, path), records.join(""), { mode: 0o600 });
  }
  return counts;
}
