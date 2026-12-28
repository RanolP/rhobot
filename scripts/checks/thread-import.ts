// thread_import: copying part of one thread's history into another (a channel split off for a topic gets the earlier talk).
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { Orchestrator } from "../../src/orchestrator/orchestrator.ts";
import { Transcript } from "../../src/memory/transcript.ts";
import { placeImported } from "../../src/orchestrator/threads.ts";
import type { ThreadHandler } from "../../src/threads/thread-handler.ts";
import { ScriptedRouter } from "../../src/router/scripted.ts";
import { logItems } from "../../src/panel/log-items.ts";
import { titleOf } from "../../src/panel/thread-list.ts";
import { tmp, finish } from "../check-light.ts";

let passed = false;
try {
  // ti. Regression caught: there was no way to carry a conversation into the channel split off for it, so the channel
  // started blank while its history sat in the main conversation; a copy must keep its own time and direction, show at
  // that time (not below the import) marked as moved, survive a restart, leave the source intact, and not repeat.
  const dir = await mkdtemp(join(tmp, "ti-"));
  const ids: Record<string, string> = {};
  const r = new ScriptedRouter(({ state, criteria }) => {
    if (state.type === "start") return "새 스레드";
    if (state.type === "follow") return Object.keys(criteria).find((l) => l === `thread:${ids["main"]}`) ?? "Unspecified";
    return "Null";
  });
  const quiet: ThreadHandler = { name: "threads", receive() {} };
  const transcript = new Transcript(join(dir, "transcripts"));
  const mk = () => new Orchestrator({ router: r, interfaces: () => [], threadHandler: quiet, unspecifiedFile: join(dir, "u.jsonl"), dataDir: dir, transcript, log: () => {} });
  const o = mk();
  o.start();
  const first = o.submit("check", { type: "start", payload: { text: "주제A 시작해 줘" } });
  await o.idle();
  ids["main"] = o.threads.list()[0]!.id;
  const main = ids["main"];
  await new Promise((res) => setTimeout(res, 5));
  o.submit("check", { type: "follow", payload: { text: "주제A 결과 봤어" } });
  await o.idle();
  await new Promise((res) => setTimeout(res, 5));
  o.submit("check", { type: "follow", payload: { text: "딴 얘기" } });
  await o.idle();
  await new Promise((res) => setTimeout(res, 5));
  const channel = (await o.openThread({ interface: "Console" }, undefined)).id;
  // The channel's opening event: in in the channel, out in the thread that split it off (as a real split is recorded).
  const opening = o.submit("check", { type: "note", threadId: channel, payload: { text: "채널 시작 주제A" } });
  await o.idle();
  o.threads.recordEvent(main, opening.id, "out");

  const result = o.importHistory(main, channel, { query: "주제A" }, main);
  // The opening event matches the query but the channel already holds it (in the other direction): not copied twice.
  assert.equal(result.already, 1);
  assert.equal(result.imported, 2);
  assert.equal(result.lines.length, 2);
  await o.idle();
  const texts = (id: string) => o.threadLog(id)!.log.map((l) => `${l.importedFrom === undefined ? "" : "↳"}${(l.event.payload as { text?: string } | undefined)?.text ?? l.event.type}`);
  // Copied entries sit at their own (earlier) time, above the channel's own start; the target learns them as one event.
  assert.deepEqual(texts(channel), ["↳주제A 시작해 줘", "↳주제A 결과 봤어", "채널 시작 주제A", "thread.imported"]);
  const learned = o.threadLog(channel)!.log.at(-1)!.event.payload as { from?: string; count?: number; lines?: string[] };
  assert.deepEqual([learned.from, learned.count, learned.lines?.length], [main, 2, 2]);
  // Copy, not move; copying again is a no-op (and the import notice is not sent twice).
  assert.deepEqual(texts(main), ["주제A 시작해 줘", "주제A 결과 봤어", "딴 얘기", "채널 시작 주제A"]);
  assert.deepEqual(o.importHistory(main, channel, { eventIds: [first.id] }, main), { imported: 0, already: 1, lines: [] });
  await o.idle();
  assert.equal(o.threadLog(channel)!.log.filter((l) => l.event.type === "thread.imported").length, 1);
  assert.throws(() => o.importHistory(main, channel, { eventIds: ["nope"] }), /not in thread/);
  assert.throws(() => o.importHistory(main, "closed-or-unknown", { query: "x" }), /no open thread/);
  assert.throws(() => o.importHistory(main, channel, {}), /give eventIds/);
  // An imported user message is neither the channel's first event nor its title.
  assert.equal(o.threads.firstIn(channel), o.threadLog(channel)!.log[2]!.event.id);
  assert.equal(titleOf(o.threadLog(channel)!.log), "채널 시작 주제A");
  // The archive tells a copy from the thread's own entry, so latency can leave it out.
  const archived = (threadId: string) => transcript.search({ threadId, around: first.id, radius: 0 }).map((x) => x.importedFrom);
  assert.deepEqual([archived(channel), archived(main)], [[main], [undefined]]);
  // The panel marks a copied entry with where it came from.
  const moved = { id: main, title: main };
  assert.ok(logItems(o.threadLog(channel)!.log).log.some((x) => x.kind === "sys" && x.moved?.id === main), "an imported system line is marked in the panel");
  const said = { id: "said", type: "telegram.message", source: "Telegram", payload: { text: "주제A" }, createdAt: "2026-12-12T00:00:00.000Z" };
  const origin = (importedFrom?: string) => logItems([{ direction: "in", event: said, ...(importedFrom === undefined ? {} : { importedFrom }) }]).log.flatMap((x) => (x.kind === "msg" ? [x.origin] : []));
  assert.deepEqual(origin(main), [{ ...moved, moved: true }], "an imported message is marked in the panel");
  assert.deepEqual(origin(), [undefined], "an own message is not marked");
  // Regression caught: a follow-up the user said in the main conversation could not reach the child doing that work: the
  // import said "context only" and cut the words at 400 characters. With ask it arrives whole, as work to act on, even when
  // the child already holds the line.
  const child = (await o.openThread({ interface: "Console" }, undefined)).id;
  const long = `입력창은 아래에 고정해 줘 ${"가".repeat(500)}`;
  const followUp = o.submit("check", { type: "follow", payload: { text: long } });
  await o.idle();
  const handed = () => o.threadLog(child)!.log.filter((l) => l.event.type === "thread.imported").map((l) => l.event.payload as { ask?: string; note: string; lines: string[] });
  assert.equal(o.importHistory(main, child, { eventIds: [followUp.id], ask: "입력창 위치 변경" }, main).imported, 1);
  await o.idle();
  assert.equal(handed().length, 1);
  assert.equal(handed()[0]!.ask, "입력창 위치 변경");
  assert.ok(handed()[0]!.lines[0]!.includes(long), "the user's words arrive whole");
  assert.doesNotMatch(handed()[0]!.note, /context only/);
  assert.equal(o.importHistory(main, child, { eventIds: [followUp.id], ask: "다시" }, main).imported, 0);
  await o.idle();
  assert.equal(handed().length, 2);
  assert.throws(() => o.importHistory(main, child, { query: "없는 말", ask: "x" }, main), /not delivered/);
  assert.throws(() => o.importHistory(main, child, { eventIds: [followUp.id], ask: "x" }, child), /another thread/);
  await o.stop();
  // A restart keeps the copies, their mark and their place.
  const o2 = mk();
  assert.deepEqual(o2.threadLog(channel)!.log.map((l) => `${l.importedFrom === undefined ? "" : "↳"}${(l.event.payload as { text?: string } | undefined)?.text ?? l.event.type}`), ["↳주제A 시작해 줘", "↳주제A 결과 봤어", "채널 시작 주제A", "thread.imported"]);
  assert.equal(o2.threads.firstIn(channel), o2.threadLog(channel)!.log[2]!.event.id);
  await o2.stop();

  // placeImported keeps the thread's own order and slots each copy before the first own entry that came later.
  const e = (id: string, at: string, importedFrom?: string) => ({ id, event: { createdAt: at }, ...(importedFrom === undefined ? {} : { importedFrom }) });
  assert.deepEqual(placeImported([e("a", "2"), e("b", "4"), e("x", "3", "m"), e("y", "1", "m"), e("z", "9", "m")]).map((l) => l.id), ["y", "a", "x", "b", "z"]);
  passed = true;
} finally {
  await finish(passed);
}
