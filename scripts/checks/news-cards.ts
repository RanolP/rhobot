// Checks: the weekly card news. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import type { Event } from "../../src/orchestrator/event.ts";
import { logItems } from "../../src/panel/log-items.ts";
import { finish, tmp as dir } from "../check-light.ts";

let passed = false;
try {
    // Card news: the picked notes come as one message a week, drawn as cards in the log. Between drops nothing is asked, a
    // failed pick is tried again an hour later, a copy that keeps failing shows the note's own words, a missed drop comes at
    // the next run with only the notes since the last one, a week without a pick says nothing, and a stopped process drops nothing.
    {
      const { dropTime, NewsCards, parseCopy, parsePick } = await import("../../src/news/cards.ts");
      const { mkdirSync: mk, writeFileSync: put } = await import("node:fs");
      const news = join(dir, "cards", "news");
      mk(join(news, "2026-01-02"), { recursive: true });
      mk(join(news, "ai-desk"), { recursive: true });
      const note = (path: string, title: string, body: string, day: string, type = "news") => put(join(news, path), `---\ntype: "${type}"\ntitle: ${JSON.stringify(title)}\ndescription: "d"\nsource: "https://a.example/x (read)"\ntimestamp: ${day}T01:00:00.000Z\n---\n\n${body}\n`);
      note("2026-01-02/a.md", "A", "one", "2026-01-02");
      note("2026-01-02/b.md", "B", "two", "2026-01-02");
      note("2026-01-02/minor.md", "Minor", "small", "2026-01-02");
      note("2026-01-02/old.md", "Old", "three", "2025-12-01");
      note("ai-desk/coverage.md", "Desk", "x", "2026-01-02");
      assert.deepEqual(["2026-01-02T05:00:00Z", "2026-01-03T00:59:59Z", "2026-01-03T01:00:00Z"].map((t) => new Date(dropTime(Date.parse(t))).toISOString().slice(0, 16)), ["2025-12-27T01:00", "2025-12-27T01:00", "2026-01-03T01:00"]);
      const file = join(dir, "cards", "news-cards.json");
      // The state file of the deck that came before the weekly drop: it is read as "nothing dropped yet".
      put(file, JSON.stringify({ cards: { x: {} }, read: {} }));
      const judged: { titles: string[]; shown: string[] }[] = [];
      const said: { text: string; cards: { path: string; head: string; url?: string }[] }[] = [];
      let now = "2026-01-02T05:00:00Z";
      let pickFails = true;
      let written = 0;
      const make = (during?: () => void) => new NewsCards({ newsDir: news, file, now: () => Date.parse(now), channel: () => "chan", say: (id, message) => said.push(message) > 0 && id === "chan", pick: async (notes, shown) => {
        judged.push({ titles: notes.map((n) => n.title), shown });
        during?.();
        if (pickFails) throw new Error("busy");
        return notes.filter((n) => n.title !== "Minor");
      }, write: async (n) => {
        written++;
        if (n.title === "B") throw new Error("busy");
        return { head: `${n.title}:${n.body}<`, points: ["p"] };
      } });
      const cards = make();
      await cards.run();
      pickFails = false;
      await cards.run();
      assert.deepEqual([judged, said], [[{ titles: ["A", "B", "Minor"], shown: [] }], []]);
      now = "2026-01-02T06:00:00Z";
      const stopped: InstanceType<typeof NewsCards> = make(() => stopped.stop());
      await stopped.run();
      assert.equal(said.length, 0);
      written = 0;
      await cards.run();
      await cards.run();
      assert.deepEqual([judged.length, written, said.length], [3, 4, 1]);
      assert.equal(said[0]?.text, "<b>주간 카드 뉴스</b>\n- A:one&lt;\n- B");
      assert.deepEqual(said[0]?.cards.map((c) => [c.path, c.head, c.url]), [["news/2026-01-02/a.md", "A:one<", "https://a.example/x"], ["news/2026-01-02/b.md", "B", "https://a.example/x"]]);
      // The message in the log: cards instead of its text, and it can be unread like anything rhobot said.
      const [drawn] = logItems([{ direction: "out", event: { id: "w", type: "message", source: "rhobot", createdAt: now, payload: said[0] } as unknown as Event }], new Map(), [], { id: "chan", title: (t) => t, marks: true }).log.filter((x) => x.kind === "msg");
      assert.deepEqual([drawn?.cards?.list.length, drawn?.text, drawn?.said], [2, undefined, true]);
      // Restarted, and off over the drop time.
      mk(join(news, "2026-01-04"), { recursive: true });
      note("2026-01-04/c.md", "Minor", "later", "2026-01-04");
      now = "2026-01-03T00:59:00Z";
      const again = make();
      await again.run();
      assert.equal(judged.length, 3);
      now = "2026-01-05T00:00:00Z";
      await again.run();
      await again.run();
      assert.deepEqual([judged.slice(3), said.length], [[{ titles: ["Minor"], shown: ["A:one<", "B"] }], 1]);
      const two = [{ path: "x" }, { path: "y" }] as Parameters<typeof parsePick>[1];
      assert.deepEqual([parsePick('ok {"pick":[2]}', two), parsePick('{"pick":[]}', two), parsePick('{"pick":[3]}', two), parsePick("none", two)], [[two[1]], [], undefined, undefined]);
      assert.deepEqual(parseCopy('ok {"head":"h","points":["p",3],"why":null,"caveat":"c"}'), { head: "h", points: ["p"], caveat: "c" });
      assert.equal(parseCopy('{"head":"h","points":[]}'), undefined);
    }
  passed = true;
} finally {
  await finish(passed);
}
