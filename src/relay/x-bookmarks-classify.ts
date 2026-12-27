import { existsSync, readFileSync } from "node:fs";
import { readBookmarks, removalQueue } from "./x-bookmarks-import.ts";

/**
 * The lanes the local bookmark copy was sorted into. An open model gave the answers until 2026-12-28; nothing sorts new rows
 * now, so a row without a saved answer comes back as unsorted for the agent to read itself.
 */
export const LANES: readonly string[] = ["harness", "voice", "asset", "ai", "pl", "css", "music_making", "game_dev", "taste", "other"];

/** minAdult, lanes: return only the sorted rows whose adult flag is at least this, or in one of these lanes. */
export type ClassifyRequest = { offset?: number; limit?: number; minAdult?: number; lanes?: string[] };
type Answer = { lane: string; p: number; flags: Record<string, number> };
type Row = { i: number; id: string; author?: string; text: string };
export type Classified = { total: number; next?: number; rows: (Row & Answer)[]; unsorted: Row[] };

/** Rows [offset, offset + limit) of the copy, those already off X or queued to come off skipped. next: the offset to continue from (absent at the end). */
export function classifyBookmarks(file: string, request: ClassifyRequest, saved: string): Classified {
  const { lanes, minAdult = 0 } = request;
  const unknown = lanes?.find((lane) => !LANES.includes(lane));
  if (unknown !== undefined) throw new Error(`unknown lane ${unknown}: use ${LANES.join(", ")}`);
  const answers = existsSync(saved) ? (JSON.parse(readFileSync(saved, "utf8")) as { answers: Record<string, Answer> }).answers : {};
  const all = readBookmarks(file);
  const offset = Math.max(0, request.offset ?? 0);
  const end = Math.min(all.length, offset + Math.max(1, Math.min(lanes === undefined ? 200 : 5000, request.limit ?? 100)));
  const queued = new Set(removalQueue(file));
  const rows: Classified["rows"] = [];
  const unsorted: Row[] = [];
  for (const [n, b] of all.slice(offset, end).entries()) {
    if (b.removedAt !== undefined || queued.has(b.id)) continue;
    const answer = answers[b.id];
    const text = (b.text ?? "").replace(/\s+/g, " ").trim();
    const row = { i: offset + n, id: b.id, ...(b.author === undefined ? {} : { author: b.author }) };
    if (answer === undefined) unsorted.push({ ...row, text: text.slice(0, 280) });
    else if ((answer.flags["adult"] ?? 1) >= minAdult && (lanes === undefined || lanes.includes(answer.lane))) rows.push({ ...row, ...answer, text: text.slice(0, 60) });
  }
  return { total: all.length, ...(end < all.length ? { next: end } : {}), rows, unsorted };
}
