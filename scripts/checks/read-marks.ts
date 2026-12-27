// Checks: what of a conversation is still unread. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import type { Event } from "../../src/orchestrator/event.ts";
import type { Item } from "../../src/panel/log-types.ts";
import { finish, tmp as dir } from "../check-light.ts";
import { get, openPanel, post } from "../check-panel.ts";

let passed = false;
try {
    // Read marks: history from before the store is read, what rhobot says after the mark is unread (its reactions, progress and
    // the user's own words are not), reading only moves forward, and "안 읽음으로" takes that message and the later ones back.
    {
      const { ReadMarks } = await import("../../src/panel/read-marks.ts");
      const at = (m: number) => new Date(Date.UTC(2026, 0, 1, 0, m)).toISOString();
      const ev = (id: string, m: number, type = "message", payload: unknown = { text: id }) => ({ id, type, source: "AgentThread", createdAt: at(m), payload }) as unknown as Event;
      const log = [
        { direction: "out" as const, event: ev("old", 1) },
        { direction: "out" as const, event: ev("n1", 5) },
        { direction: "in" as const, event: ev("me", 6, "webchat.message") },
        { direction: "out" as const, event: ev("p", 7, "message", { text: "p", progress: {} }) },
        { direction: "out" as const, event: ev("n2", 8, "message", { text: "n2", cards: [{ path: "a", at: at(1), head: "A", points: ["p"] }, { path: "b", at: at(1), head: "B", points: ["p"] }] }) },
      ];
      const file = join(dir, "panel-read.json");
      const pr = await openPanel({ threads: () => [{ id: "w1", origin: { interface: "WebChat" } }, { id: "t1", origin: { interface: "TelegramDM" } }], conversation: () => ({ open: true, log, ui: [] }) }, { readMarks: new ReadMarks(file, () => {}, new Date(at(3))) });
      const unread = async () => ((await (await get(pr, "/api/sidebar")).json()) as { unread: Record<string, number> }).unread;
      const read = async () => ((await (await get(pr, "/api/threads/w1/view")).json()) as { read?: { at: string; back: number }; log: Item[] });
      assert.deepEqual(await unread(), { w1: 2 });
      const v = await read();
      assert.deepEqual(v.read, { at: at(3), back: 4 });
      assert.deepEqual(v.log.filter((x) => x.kind === "msg" && x.said).map((x) => x.id), ["old", "n1", "n2"]);
      assert.ok(!(await (await get(pr, "/api/threads/t1/view")).text()).includes('"said"'));
      assert.equal((await post(pr, "/api/threads/read", { id: "w1", upTo: at(8) })).status, 200);
      assert.equal((await post(pr, "/api/threads/read", { id: "w1", upTo: at(5) })).status, 200);
      assert.deepEqual(await unread(), {});
      assert.equal((await post(pr, "/api/threads/read", { id: "w1", from: at(8) })).status, 200);
      assert.deepEqual(await unread(), { w1: 1 });
      assert.equal((await post(pr, "/api/threads/read", { id: "w1" })).status, 400);
      assert.equal((await post(pr, "/api/threads/read", { id: "nope", upTo: at(8) })).status, 409);
      // Cards seen in a card news message: the view says how many, its stamp moves with it, and it only moves forward.
      const deck = async () => {
        const w = (await read()) as { stamp?: string; log: Item[] };
        return { stamp: w.stamp, seen: w.log.flatMap((x) => (x.kind === "msg" && x.cards ? [x.cards.seen] : [])) };
      };
      const saw = async (message: string, seen: number) => (await post(pr, "/api/cards/seen", { id: "w1", message, seen })).status;
      const before = await deck();
      assert.deepEqual([before.seen, await saw("n2", 2), await saw("n2", 1), await saw("n2", 3), await saw("n1", 1)], [[0], 200, 200, 400, 409]);
      const after = await deck();
      assert.deepEqual([after.seen, after.stamp !== before.stamp, new ReadMarks(file).cards("w1")], [[2], true, { n2: 2 }]);
      assert.ok(new ReadMarks(file).at("w1") < at(8) &&new ReadMarks(file).at("other") === at(3)); // kept across a restart
      await pr.close();
      // An ended topic's result can still be unread, and opening it reads it.
      const pe = await openPanel({ endedThreads: () => [{ id: "e1", origin: { interface: "WebChat" }, causeType: "thread.split", endedAt: new Date().toISOString() }], conversation: () => ({ open: false, log, ui: [] }) }, { readMarks: new ReadMarks(undefined, () => {}, new Date(at(3))) });
      const endedUnread = async () => ((await (await get(pe, "/api/sidebar")).json()) as { unread: Record<string, number> }).unread;
      assert.deepEqual(await endedUnread(), { e1: 2 });
      assert.deepEqual(((await (await get(pe, "/api/threads/e1/view")).json()) as { read?: { at: string } }).read?.at, at(3));
      assert.equal((await post(pe, "/api/threads/read", { id: "e1", upTo: at(8) })).status, 200);
      assert.deepEqual(await endedUnread(), {});
      await pe.close();
    }
  passed = true;
} finally {
  await finish(passed);
}
