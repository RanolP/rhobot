// Checks: the panel's lists and calendars (threads, schedules, followers) from their data. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import type { Event } from "../../src/orchestrator/event.ts";
import { followerMonth, kstToday, readDays, shiftMonth } from "../../src/panel/followers.ts";
import { guestTalk, threadForest, titleOf } from "../../src/panel/thread-list.ts";
import { byFrequency, cadence, dayTime, frequency, monthOf, occurrences, scheduleHeadline, until as untilWords, weekOf } from "../../src/panel/schedules.ts";
import { finish } from "../check-light.ts";

let passed = false;
try {
    // Schedules read as words: cadence for common crons (others stay raw), a short headline, soonest first, runs as marks.
    assert.deepEqual([cadence("40 15 * * 1-5"), cadence("0 10 * * 1"), cadence("0 10,14 * * *"), cadence("*/5 * * * *"), cadence(undefined)], ["평일 15:40", "매주 월 10:00", "매일 10·14시", "*/5 * * * *", "한 번"]);
    assert.equal(scheduleHeadline("주간 셀프리뷰: (1) 길게 이어지는 절차"), "주간 셀프리뷰");
    {
      // A finished dispatch leaves the thread list once it has been over for a while; a running or just-ended one stays under its parent.
      const now = Date.parse("2026-12-14T12:00:00Z");
      const dsp = (id: string, finishedAt?: string) => ({ id, threadId: "P", title: id, instructions: "", startedAt: "2026-12-14T10:00:00Z", ...(finishedAt === undefined ? {} : { finishedAt }) });
      const forest = threadForest([{ id: "P", origin: { interface: "WebChat" } }], [], new Map(), [dsp("run"), dsp("fresh", "2026-12-14T11:50:00Z"), dsp("old", "2026-12-14T10:30:00Z")], now);
      assert.deepEqual(forest.live.map((r) => r.node.id), ["P", "run", "fresh"]);
      // Only a split marked as a standing channel carries channel; a carved-out job under the same parent does not.
      const split = threadForest([{ id: "P", origin: { interface: "WebChat" } }, { id: "C", origin: { interface: "WebChat" }, parent: "P", causeType: "thread.split", channel: true }, { id: "J", origin: { interface: "WebChat" }, parent: "P", causeType: "thread.split" }], [], new Map(), [], now);
      assert.deepEqual(split.live.filter((r) => r.node.channel === true).map((r) => r.node.id), ["C"]);
      // A split that is no standing channel is a temporary topic until it has been quiet for 72 hours; the thread itself stays open.
      const web = { interface: "WebChat" };
      const topicAt = (id: string, lastActivity: string, extra: { channel?: boolean; widget?: string; causeType?: string } = {}) => ({ id, origin: web, parent: "P", causeType: "thread.split", lastActivity, ...extra });
      const temp = threadForest([{ id: "P", origin: web }, topicAt("in", "2026-12-11T12:00:01Z"), topicAt("out", "2026-12-11T12:00:00Z"), topicAt("chan", "2026-12-14T11:00:00Z", { channel: true }), topicAt("wid", "2026-12-14T11:00:00Z", { widget: "todo" }), topicAt("rss", "2026-12-14T11:00:00Z", { causeType: "rss.item" })], [], new Map(), [], now);
      assert.deepEqual(temp.live.filter((r) => r.node.temp === true).map((r) => r.node.id), ["in"]);
      assert.equal(temp.live.some((r) => r.node.id === "out"), true);
      // An ended one leaves an hour after its end, but one with an unread result stays; an ended channel or event thread is never listed.
      const over = (id: string, endedAt: string, extra: { channel?: boolean; unread?: boolean; causeType?: string } = {}) => ({ id, origin: web, parent: "P", causeType: "thread.split", endedAt, ...extra });
      const done = threadForest([{ id: "P", origin: web }], [over("just", "2026-12-14T11:00:01Z"), over("read", "2026-12-14T11:00:00Z"), over("unseen", "2026-12-11T12:00:01Z", { unread: true }), over("ancient", "2026-12-11T12:00:00Z", { unread: true }), over("chan", "2026-12-14T11:59:00Z", { channel: true }), over("rss", "2026-12-14T11:59:00Z", { causeType: "rss.item" })], new Map(), [], now);
      assert.deepEqual([...done.live, ...done.ended].filter((r) => r.node.temp === true).map((r) => r.node.id).sort(), ["just", "unseen"]);
      // A Slack mention's thread is one too, also once it has answered and ended; a chatter the bot only read is not.
      const slack = { interface: "Slack" };
      const asked = threadForest([{ id: "now", origin: slack, lastActivity: "2026-12-14T11:59:00Z", guest: true }], [{ id: "answered", origin: slack, endedAt: "2026-12-14T11:00:01Z", guest: true }, { id: "stale", origin: slack, endedAt: "2026-12-14T11:00:00Z", guest: true }, { id: "read", origin: slack, endedAt: "2026-12-14T11:00:00Z" }], new Map(), [], now);
      assert.deepEqual([...asked.live, ...asked.ended].filter((r) => r.node.temp === true).map((r) => r.node.id), ["now", "answered"]);
      const said = (direction: "in" | "out", type: string, payload: unknown) => ({ direction, event: { id: "e", type, source: "Slack", createdAt: "2026-12-14T11:00:00Z", payload } as unknown as Event });
      const chatter = said("in", "slack.mention", { text: "잡담", chatter: true });
      const visit = said("in", "slack.mention", { text: "들를 차례", loungeNews: true });
      const spoke = said("out", "message", { text: "한마디" });
      assert.deepEqual([[said("in", "slack.mention", { text: "질문" })], [chatter], [chatter, spoke], [visit, spoke], [chatter, spoke, said("in", "slack.mention", { text: "답장" })]].map(guestTalk), [true, false, false, false, true]);
      assert.equal(titleOf([said("in", "slack.mention", { text: "<@U0AB12> 하루 최대 <@U0CD34> 기록은?" })]), "하루 최대 기록은?");
    }
    const schedNow = Date.parse("2026-12-10T12:00:00+09:00");
    const sched = byFrequency([
      { id: "s2", threadId: "T2", text: "later", next: "2026-12-14T10:00:00+09:00", cron: "0 10 * * 1" },
      { id: "s1", threadId: "T1", text: "sooner", next: "2026-12-10T13:00:00+09:00", cron: "0 13 * * *", runs: [{ at: "2026-12-09T13:00:00+09:00", by: "due", ok: false, note: "login expired" }] },
      { id: "s3", threadId: "T3", text: "held", next: null, cron: "0 9 * * *", paused: true },
    ]);
    // Grouped by frequency (매일 before 주간), soonest first and paused last inside a group.
    assert.deepEqual(["0 * * * *", "0 8-23 * * *", "30 6 * * *", "0 10,14 * * *", "30 9 * * 1-5", "0 9 * * 1", "0 20 1 * *", undefined].map(frequency), ["매시", "매시", "매일", "매일", "평일", "주간", "월간", "한 번"]);
    assert.deepEqual(sched.map((g) => [g.name, g.rows.map((x) => x.text)]), [["매일", ["sooner", "held"]], ["주간", ["later"]]]);
    const near = "2026-12-10T13:00:00+09:00", far = "2026-12-14T10:00:00+09:00";
    assert.deepEqual([untilWords(near, schedNow), dayTime(near, schedNow), untilWords(far, schedNow), dayTime(far, schedNow), dayTime("2026-12-11T00:10:00+09:00", schedNow)], ["1시간 뒤", "오늘 13:00", "4일 뒤", "12/14 (월) 10:00", "내일 00:10"]);
    // Calendars: a weekday cron lands on Mon–Fri of this week; a 4-times-a-day cron folds into one "×4" chip per month cell.
    const weekRows = [{ id: "w", threadId: "T", text: "환율 체크: 길게", next: null, cron: "40 15 * * 1-5" }, { id: "q", threadId: "T", text: "쿼터", next: null, cron: "0 10,14,18,22 * * *" }, { id: "p", threadId: "T", text: "멈춤", next: null, cron: "0 9 * * *", paused: true as const }];
    assert.equal(occurrences(weekRows.slice(0, 1), Date.parse("2026-12-07T00:00:00+09:00"), Date.parse("2026-12-14T00:00:00+09:00")).length, 5);
    const week = weekOf(weekRows, schedNow);
    assert.deepEqual([week.range, week.days.findIndex((d) => d.today), week.hours.map((h) => h.hour)], ["12/7 – 12/13", 3, ["10:00", "14:00", "15:00", "18:00", "22:00"]]);
    assert.deepEqual(week.hours[2]?.cells.map((c) => c.chips.map((x) => x.row.id)), [["w"], ["w"], ["w"], ["w"], ["w"], [], []]);
    const month = monthOf(weekRows, schedNow);
    const cell = month.days.find((d) => d.today);
    assert.deepEqual([month.title, month.days.length % 7, cell?.date, cell?.chips.map((c) => [c.row.id, c.times.length])], ["2026년 12월", 0, 10, [["q", 4], ["w", 1]]]);
    // The follower calendar: whole weeks Mon–Sun, a day's count in its own cell, the month's sums its own; a broken file costs only its day.
    {
      const who = (handle: string) => ({ handle, name: handle });
      const days = readDays([
        { name: "2026-12-21.json", text: JSON.stringify({ date: "2026-12-21", x: { count: 12, added: [who("a"), who("b")], removed: [who("c")] } }) },
        { name: "2026-12-22.json", text: "{" },
        { name: "2026-11-30.json", text: JSON.stringify({ date: "2026-11-30", x: { count: 11, added: [who("d")] } }) },
      ]);
      assert.deepEqual(days.map((d) => [d.date, d.note !== undefined]), [["2026-11-30", false], ["2026-12-21", false], ["2026-12-22", true]]);
      const dec = followerMonth(days, "2026-12");
      assert.deepEqual([dec.title, dec.plus, dec.minus, dec.cells.length, dec.cells[0]?.date, dec.cells[0]?.out, dec.cells[0]?.found?.x?.count], ["2026년 12월", 2, 1, 35, "2026-11-30", true, 11]);
      assert.deepEqual([dec.cells.find((c) => c.date === "2026-12-21")?.found?.x?.count, shiftMonth("2026-12", 1), shiftMonth("2026-01", -1), kstToday(Date.parse("2026-12-24T15:30:00Z"))], [12, "2027-01", "2025-12", "2026-12-25"]);
    }
  passed = true;
} finally {
  await finish(passed);
}
