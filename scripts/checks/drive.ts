// Checks: drive. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import type { Event } from "../../src/orchestrator/event.ts";
import { createBudget } from "../../src/observers/budget.ts";
import { Scheduler } from "../../src/scheduler/scheduler.ts";
import { toolCatalog } from "../../src/threads/tools.ts";
import { type AgentTools } from "../../src/threads/agent-thread.ts";
import { DRIVE_SOURCE, Drive, IDLE_AFTER_MS, IDLE_DAY_MAX_MS, IDLE_QUIET_MAX_MS, digestKey, driveRoute, idlePayload, inQuietHours, type AgendaItem, type Digest } from "../../src/drive/drive.ts";
import { parseDrive } from "../../src/config/settings.ts";
import { tmp, logs, until, finish } from "../check-light.ts";

let passed = false;
try {
  // drive. Regression caught: an agenda item never falls due, falls due twice or across a restart, outlives its expiry; trust is
  // earned as fast as it is lost, a "stop" does not mute, quiet hours or the daily cap let a non-urgent initiative through, the
  // gate acts on something irreversible, a stale tick fires after downtime, or a tick without a thread is not given one.
  {
    let clock = Date.parse("2026-12-07T10:00:00+09:00"); // a Monday, outside quiet hours
    const driveFile = join(tmp, "drive", "drive.jsonl");
    const dues: AgendaItem[] = [];
    const ticks: Digest[] = [];
    const config = { enabled: true, tickCron: "10 9,13,18 * * 1-5", prepareCron: "30 5 * * 1-5", quietHours: [22, 9] as [number, number], dailyCap: 2 };
    const make = () => new Drive({ file: driveFile, config, now: () => clock, due: (i) => dues.push(i), tick: (d) => ticks.push(d), log: (m) => logs.push(m) });
    const d1 = make();
    const { id } = d1.agendaAdd("t1", { drive: "closure", what: "PR 리뷰 상태 확인", why: "3일째 대기", due: "2h", expires: "2d" });
    assert.throws(() => d1.agendaAdd("t1", { drive: "greed", what: "x", why: "y" }), /drive must be/);
    assert.throws(() => d1.agendaAdd("t1", { drive: "closure", what: "x", why: "y", due: "2026-01-01T00:00" }), /already past/);
    d1.tick();
    assert.equal(dues.length, 0);
    clock += 2 * 3_600_000;
    d1.tick();
    d1.tick();
    assert.deepEqual(dues.map((i) => i.id), [id]);
    d1.stop();
    const d2 = make(); // restart: fired stays fired, the item stays open
    d2.tick();
    assert.equal(dues.length, 1);
    assert.deepEqual(d2.agendaOpen("t1").map((i) => i.id), [id]);
    assert.deepEqual(d2.agendaOpen("t2"), []);
    clock += 2 * 86_400_000; // past its expiry
    d2.tick();
    assert.deepEqual(d2.agendaOpen(), []);
    const other = d2.agendaAdd("t2", { drive: "curiosity", what: "a", why: "b" });
    assert.equal(d2.agendaClose(other.id, "done", "ok"), true);
    assert.equal(d2.agendaClose(other.id, "done"), false);

    // Prospective memory: a related observation is not readiness (wait keeps it open); act retires a once item but not a recurring one;
    // invalidated drops; evidence only grows; verdicts survive a restart.
    const once = d2.agendaAdd("t3", { drive: "anticipation", what: "슬라이드 공유", why: "요청", condition: "승인 나면", occurrence: "once", evidence: ["e1"] });
    const rec = d2.agendaAdd("t3", { drive: "anticipation", what: "달러 확인", why: "요청", occurrence: "recurring" });
    assert.throws(() => d2.agendaAdd("t3", { drive: "closure", what: "x", why: "y", occurrence: "sometimes" }), /occurrence must be/);
    const cs = (r: { closed: boolean; status: string } | undefined) => r && { closed: r.closed, status: r.status };
    const waited = d2.agendaAssess(once.id, "wait", "수정 논의만 있음", ["e2"]);
    assert.deepEqual(cs(waited), { closed: false, status: "open" });
    assert.equal(waited?.deferrals, 1, "wait counts as a deferral");
    assert.deepEqual(d2.agendaOpen("t3").find((i) => i.id === once.id)?.evidence, ["e1", "e2"]);
    assert.deepEqual(cs(d2.agendaAssess(once.id, "act")), { closed: true, status: "done" });
    assert.deepEqual(cs(d2.agendaAssess(rec.id, "act")), { closed: false, status: "open" });
    assert.equal(d2.agendaAssess(once.id, "act"), undefined);
    d2.agendaClose(rec.id, "dropped");
    const pmFile = join(tmp, "drive", "pm.jsonl");
    const pm = () => new Drive({ file: pmFile, config, now: () => clock, due: () => {}, log: (m) => logs.push(m) });
    const p1 = pm();
    const pr = p1.agendaAdd("t3", { drive: "anticipation", what: "달러 확인", why: "요청", occurrence: "recurring" });
    p1.agendaAssess(pr.id, "act");
    p1.stop();
    const p2 = pm();
    assert.deepEqual(p2.agendaOpen("t3").map((i) => [i.id, i.lastVerdict?.verdict]), [[pr.id, "act"]]);
    assert.deepEqual(cs(p2.agendaAssess(pr.id, "invalidated", "취소")), { closed: true, status: "dropped" });

    // Regression caught: agenda items sit unscored and implementable rhobot changes are parked instead of built.
    assert.throws(() => p2.agendaAdd("t4", { drive: "competence", what: "x", why: "y", urgency: 2 }), /between 0 and 1/);
    const low = p2.agendaAdd("t4", { drive: "competence", what: "나중", why: "y", urgency: 0.1, impact: 0.2, effort: 0.9 });
    const high = p2.agendaAdd("t4", { drive: "competence", what: "지금 고칠 것", why: "y", urgency: 0.9, impact: 0.9, effort: 0.2, implementable: true });
    assert.ok(high.hint !== undefined && /build it this turn/.test(high.hint) && low.hint === undefined, JSON.stringify(high));
    const dg = p2.status();
    assert.deepEqual(dg.implementable.map((i) => i.id), [high.id]);
    assert.ok(dg.agenda.findIndex((i) => i.id === high.id) < dg.agenda.findIndex((i) => i.id === low.id), "digest sorts by priority");
    p2.agendaAssess(low.id, "wait", undefined, undefined, { implementable: true, urgency: 1 });
    // Regression caught: items that wait on something outside fill the list of what to build now, on every idle wake.
    p2.agendaAdd("t4", { drive: "competence", what: "월요일 수치 뒤에 고칠 것", why: "y", urgency: 1, impact: 1, condition: "월요일 수치가 나온 뒤", implementable: true });
    assert.deepEqual(p2.status().implementable.map((i) => i.id), [high.id], "waiting items are not listed as buildable now");
    p2.stop();
    const p3 = pm();
    const relow = p3.agendaOpen("t4").find((i) => i.id === low.id);
    assert.ok(relow?.implementable === true && relow.urgency === 1 && relow.deferrals === 1, "scores and deferrals survive a restart");
    p3.stop();

    // Regression caught: the digest carries the whole agenda, so a tick spends its context reading hundreds of items (mostly about
    // rhobot itself) and hands off or ends before it looks at the user's day.
    {
      const big = new Drive({ file: join(tmp, "drive", "big.jsonl"), config, now: () => clock, due: () => {}, log: (m) => logs.push(m) });
      const long = "가".repeat(600);
      for (let n = 0; n < 240; n++) big.agendaAdd("t", { drive: "competence", what: long, why: long, condition: long, evidence: [long], urgency: 1, impact: 1, implementable: true });
      const mine = big.agendaAdd("t", { drive: "anticipation", what: "공연 전날 이동 시간", why: "y", urgency: 0.1, impact: 0.1 });
      const ready = big.agendaAdd("t", { drive: "competence", what: "준비된 것", why: "y", urgency: 0, impact: 0, evidence: ["e1", "prepared/a.md"] });
      const st = big.status();
      assert.ok(JSON.stringify(st).length < 30_000, `digest is ${JSON.stringify(st).length} characters`);
      assert.deepEqual(st.agenda.slice(0, 2).map((i) => i.id), [ready.id, mine.id], "prepared work, then the user's items, before rhobot's own");
      assert.deepEqual(st.agenda[0]?.evidence, ["prepared/a.md"]);
      assert.match(st.agendaLeftOut ?? "", /^212 more open items \(242 in all/);
      big.stop();
    }

    // Forgetting and sudden recall. Regression caught: an item left alone keeps its place forever, a deferral keeps it fresh, or
    // the user's words bring back something by one everyday word, something just worked on, or the same thing every message.
    {
      const file = join(tmp, "drive", "mind.jsonl");
      const mk = () => new Drive({ file, config, now: () => clock, due: () => {}, log: () => {} }); // a recall is logged on purpose
      const m1 = mk();
      const old = m1.agendaAdd("t", { drive: "curiosity", what: "젓가락 손잡이 재질 비교", why: "y", urgency: 0.6, impact: 0.6 });
      const kept = m1.agendaAdd("t", { drive: "curiosity", what: "배포 기록 화면 정리", why: "y", urgency: 0.6, impact: 0.6 });
      for (let n = 0; n < 6; n++) m1.agendaAdd("t", { drive: "competence", what: `배포 뒤 확인 ${"나다라마바사"[n]}항목`, why: "y" });
      assert.equal(m1.comesToMind("젓가락 손잡이 재질 뭐가 좋아?"), undefined, "nothing just added comes to mind");
      clock += 14 * 86_400_000;
      m1.agendaAssess(old.id, "wait");
      m1.agendaAssess(kept.id, "observe");
      const recent = m1.agendaAdd("t", { drive: "curiosity", what: "새로 생긴 일", why: "y", urgency: 0.4, impact: 0.4 });
      assert.deepEqual(m1.status().agenda.slice(0, 3).map((i) => i.id), [kept.id, recent.id, old.id], "an item left alone fades behind a newer, lesser one, and a wait does not refresh it");
      clock += 2 * 86_400_000;
      assert.equal(m1.comesToMind("배포 된 거 맞아?"), undefined, "an everyday word cues nothing");
      assert.equal(m1.comesToMind("젓가락 재질 샀어"), undefined, "two shared words are chance");
      assert.equal(m1.comesToMind("젓가락은 젓가락을 젓가락이 재질이"), undefined, "one word with several endings counts once");
      assert.equal(m1.comesToMind('<pasted_content id="a1">\n젓가락 손잡이 재질\n</pasted_content id="a1">'), undefined, "pasted text is not the user's words");
      assert.equal(m1.comesToMind('<pasted_content id="a1">\n</pasted_content>\n젓가락 손잡이 재질\n</pasted_content id="a1">'), undefined, "a closing tag quoted inside does not end the paste");
      assert.equal(m1.comesToMind("젓가락은 손잡이 재질이 중요하지")?.id, old.id, "endings do not hide a word");
      m1.stop();
      const m2 = mk();
      assert.equal(m2.comesToMind("젓가락 손잡이 재질 뭐가 좋아?"), undefined, "not again within the gap, across a restart");
      assert.equal(m2.agendaOpen().length, 9, "forgetting deletes nothing");
      m2.stop();
    }

    // Trust: a rejection costs twice what an acceptance earns; a stop mutes the category for 7 days.
    clock = Date.parse("2026-12-14T10:00:00+09:00");
    const a1 = d2.log("t1", { category: "pr-review", mode: "suggest", what: "a", why: "b" });
    assert.equal(d2.feedback({ threadId: "t1", id: a1.id, outcome: "accepted" }).trust, 0.6);
    const a2 = d2.log("t1", { category: "pr-review", mode: "suggest", what: "a", why: "b" });
    assert.equal(d2.feedback({ threadId: "t1", id: a2.id, outcome: "rejected" }).trust, 0.4);
    assert.equal(d2.usedToday(), 2);
    assert.throws(() => d2.feedback({ threadId: "t1", id: "nope", outcome: "accepted" }), /no initiative/);
    assert.equal(d2.feedback({ threadId: "t1", outcome: "missed", category: "reminder" }).trust, 0.6);
    assert.equal(d2.usedToday(), 2, "a missed need is not an unsolicited message");
    // Daily cap (2) reached: only urgent passes; a worthwhile one is prepared quietly, a slight one stays silent.
    assert.equal(d2.gate({ category: "reminder", pNeed: 0.9, value: 0.9, reversible: true }).mode, "prepare");
    assert.equal(d2.gate({ category: "reminder", pNeed: 0.4, value: 0.5, reversible: true }).mode, "silent");
    const prep = d2.log("t1", { category: "reminder", mode: "prepare", what: "a", why: "b" });
    assert.equal(d2.usedToday(), 2, "prepared work is not an unsolicited message");
    assert.notEqual(d2.gate({ category: "reminder", pNeed: 0.9, value: 0.9, reversible: true, urgent: true }).mode, "silent");
    clock += 86_400_000; // next day
    assert.equal(d2.gate({ category: "x", pNeed: 0.9, value: 0.9, reversible: true }).mode, "suggest");
    assert.equal(d2.gate({ category: "x", pNeed: 0.9, value: 0.9, reversible: false }).mode, "suggest");
    assert.equal(d2.gate({ category: "x", pNeed: 0.3, value: 0.9, reversible: true }).mode, "silent");
    assert.equal(d2.gate({ category: "x", pNeed: 0.45, value: 1, reversible: true }).mode, "ask");
    // Likely but not worth an interruption: prepare, not silence.
    assert.equal(d2.gate({ category: "x", pNeed: 0.6, value: 0.6, reversible: false }).mode, "prepare");
    assert.equal(d2.status().recent.find((r) => r.id === prep.id)?.outcome, "pending", "prepared work never turns into ignored");
    // Earned trust lets a reversible action through, never an irreversible one.
    for (let n = 0; n < 3; n++) d2.feedback({ threadId: "t1", outcome: "missed", category: "reminder" });
    assert.ok(d2.trust("reminder") >= 0.75);
    assert.equal(d2.gate({ category: "reminder", pNeed: 0.9, value: 0.9, reversible: true }).mode, "execute");
    assert.equal(d2.gate({ category: "reminder", pNeed: 0.9, value: 0.9, reversible: false }).mode, "suggest");
    // An initiative left unanswered for 48h counts as ignored.
    const quiet = d2.log("t1", { category: "digest", mode: "suggest", what: "a", why: "b" });
    assert.equal(d2.trust("digest"), 0.5);
    clock += 49 * 3_600_000;
    assert.equal(d2.trust("digest"), 0.45);
    assert.equal(d2.status().recent.find((r) => r.id === quiet.id)?.outcome, "ignored");
    const s = d2.log("t1", { category: "digest", mode: "suggest", what: "a", why: "b" });
    d2.feedback({ threadId: "t1", id: s.id, outcome: "stop" });
    assert.equal(d2.gate({ category: "digest", pNeed: 1, value: 1, reversible: true, urgent: true }).mode, "silent");
    clock += 8 * 86_400_000;
    assert.equal(d2.mutedUntil("digest"), undefined);
    // Quiet hours (22-09, wrapping midnight) hold back anything not urgent.
    assert.equal(inQuietHours([22, 9], Date.parse("2026-12-07T23:30:00+09:00")), true);
    assert.equal(inQuietHours([22, 9], Date.parse("2026-12-07T08:59:00+09:00")), true);
    assert.equal(inQuietHours([22, 9], Date.parse("2026-12-07T09:00:00+09:00")), false);
    assert.equal(inQuietHours([1, 5], Date.parse("2026-12-07T03:00:00+09:00")), true);
    clock = Date.parse("2026-12-22T23:00:00+09:00");
    assert.equal(d2.gate({ category: "x", pNeed: 1, value: 1, reversible: true }).mode, "prepare");
    assert.equal(d2.gate({ category: "x", pNeed: 0.2, value: 0.5, reversible: true }).mode, "silent");
    // Situated trust (Coco): similar past moments come back as precedents; two rejections there pull trust below the category's.
    clock = Date.parse("2026-12-23T11:00:00+09:00");
    for (let n = 0; n < 2; n++) {
      const r = d2.log("t1", { category: "reminder", mode: "suggest", what: "배포 결과 알림", why: "b", situation: "배포 직후 로그 확인 중" });
      d2.feedback({ threadId: "t1", id: r.id, outcome: "rejected" });
    }
    const sit = d2.gate({ category: "reminder", pNeed: 0.9, value: 0.9, reversible: true, situation: "배포 직후 로그 확인 중" });
    assert.equal(sit.precedents?.length, 2);
    assert.equal(sit.precedents?.[0]?.outcome, "rejected");
    assert.ok(sit.trust < d2.trust("reminder"), "situated trust sits below the category's");
    assert.notEqual(sit.mode, "execute");
    const elsewhere = d2.gate({ category: "reminder", pNeed: 0.9, value: 0.9, reversible: true, situation: "주간 회의 준비" });
    assert.equal(elsewhere.precedents, undefined);
    assert.equal(elsewhere.trust, d2.trust("reminder"));
    const ms = d2.feedback({ threadId: "t1", outcome: "missed", category: "pr-review", what: "리뷰 요청 놓침", situation: "PR 리뷰 요청 받고 안 봄" });
    assert.equal(d2.precedents("PR 리뷰 요청 받고 안 봄")[0]?.id, ms.id);
    // The same kind of moment in other words and particles is found, however long the past message was; an unrelated one is not.
    const lunch = d2.feedback({ threadId: "t1", outcome: "missed", category: "reminder", what: "학회 공고에서 초록 마감과 본문 마감, 온라인 발표 가능 여부, 멘토링 신청 기한을 정리해 알림", situation: "화요일 낮 회사에서 근무 중, 조금 전까지 배포 대화를 함" });
    assert.equal(d2.precedents("수요일 낮 회사에서 일하는 중, 방금 배포 이야기를 함")[0]?.id, lunch.id);
    assert.deepEqual(d2.precedents("주말 저녁 집에서 게임 추천을 받은 뒤"), []);
    d2.stop();

    // Tick: fires at its cron time, never a stale one after downtime, never when mayTick says no.
    clock = Date.parse("2026-12-07T09:00:00+09:00");
    const tickFile = join(tmp, "drive", "tick.jsonl");
    let allow = true;
    const dt = new Drive({ file: tickFile, config, now: () => clock, due: () => {}, tick: (dg) => ticks.push(dg), mayTick: () => allow, log: (m) => logs.push(m) });
    dt.tick();
    assert.equal(ticks.length, 0);
    clock = Date.parse("2026-12-07T09:10:00+09:00");
    dt.tick();
    assert.equal(ticks.length, 1);
    assert.equal(ticks[0]?.dailyCap, 2);
    clock = Date.parse("2026-12-07T18:00:00+09:00"); // 13:10 was missed by hours: skipped, not caught up
    dt.tick();
    assert.equal(ticks.length, 1);
    allow = false;
    clock = Date.parse("2026-12-07T18:10:00+09:00");
    dt.tick();
    assert.equal(ticks.length, 1);
    dt.stop();

    // Idle: raised only after IDLE_AFTER_MS with nothing busy and mayIdle allowing; raising counts as activity.
    {
      clock = Date.parse("2026-12-08T14:00:00+09:00");
      let busyNow = false;
      let slackOk = true;
      const idles: { quiet: boolean }[] = [];
      const di = new Drive({ file: join(tmp, "drive", "idle.jsonl"), config, now: () => clock, due: () => {}, idle: ({ quiet }) => idles.push({ quiet }), busy: () => busyNow, mayIdle: () => slackOk, log: (m) => logs.push(m) });
      assert.equal(di.idleCheck(), false); // first look starts the clock
      clock += IDLE_AFTER_MS - 1;
      assert.equal(di.idleCheck(), false);
      busyNow = true;
      clock += 10;
      assert.equal(di.idleCheck(), false);
      busyNow = false;
      clock += IDLE_AFTER_MS;
      assert.equal(di.idleCheck(), true);
      assert.equal(idles[0]?.quiet, false);
      assert.equal(di.idleCheck(), false); // the raised turn counts as activity
      slackOk = false;
      clock += IDLE_AFTER_MS;
      assert.equal(di.idleCheck(), false);
      slackOk = true;
      clock = Date.parse("2026-12-09T03:00:00+09:00");
      assert.equal(di.idleCheck(), true);
      assert.equal(idles[1]?.quiet, true);
      // Quiet hours back off: the next idle waits twice as long, then four times.
      clock += IDLE_AFTER_MS * 2 - 1;
      assert.equal(di.idleCheck(), false);
      clock += 1;
      assert.equal(di.idleCheck(), true);
      clock += IDLE_AFTER_MS * 4 - 1;
      assert.equal(di.idleCheck(), false);
      clock += 1;
      assert.equal(di.idleCheck(), true);
      // Capped at IDLE_QUIET_MAX_MS.
      for (let k = 0; k < 6; k++) {
        clock += IDLE_QUIET_MAX_MS;
        assert.equal(di.idleCheck(), true);
      }
      // Daytime backs off too (3, 6, 12, 24 min), capped at IDLE_DAY_MAX_MS. The hourly loop above already crossed into the
      // morning (a fresh day streak that kept growing), so a user message starts this stretch from the 3-minute pace.
      clock = Date.parse("2026-12-09T14:00:00+09:00");
      di.userActive();
      assert.equal(di.idleCheck(), true);
      clock += IDLE_AFTER_MS;
      assert.equal(di.idleCheck(), false);
      clock += IDLE_AFTER_MS;
      assert.equal(di.idleCheck(), true);
      for (let k = 0; k < 4; k++) {
        clock += IDLE_DAY_MAX_MS;
        assert.equal(di.idleCheck(), true);
      }
      clock += IDLE_DAY_MAX_MS - 1;
      assert.equal(di.idleCheck(), false);
      // A user message (or a finished deploy) brings new work: back to the 3-minute pace.
      di.userActive();
      clock += IDLE_AFTER_MS;
      assert.equal(di.idleCheck(), true);
      clock += IDLE_AFTER_MS;
      assert.equal(di.idleCheck(), false);
      di.deployDone();
      assert.equal(di.idleCheck(), true); // 3 minutes since the last idle are enough again
      di.stop();
    }
    // Boundary: the gap and the offered items survive a restart (every deploy restarts rhobot); the same items are not
    // offered again until they gain evidence.
    {
      clock = Date.parse("2026-12-08T14:00:00+09:00");
      const file = join(tmp, "drive", "boundary.jsonl");
      const raised: string[][] = [];
      const mk = () => new Drive({ file, config, now: () => clock, due: () => {}, boundary: ({ prepared }) => raised.push(prepared.map((p) => p.id)), log: (m) => logs.push(m) });
      const b1 = mk();
      const { id } = b1.agendaAdd("t", { drive: "closure", what: "x", why: "y", evidence: ["prepared/a.md"] });
      assert.equal(b1.boundary("deploy-done"), true);
      assert.deepEqual(raised, [[id]]);
      const b2 = mk(); // restarted
      clock += 3 * 3_600_000;
      assert.equal(b2.boundary("deploy-done"), false, "same item, nothing new: no boundary");
      b2.agendaAssess(id, "wait", undefined, ["prepared/b.md"]);
      assert.equal(b2.boundary("deploy-done"), true);
      const b3 = mk();
      clock += 60_000;
      b3.agendaAdd("t", { drive: "closure", what: "z", why: "y", evidence: ["prepared/c.md"] });
      assert.equal(b3.boundary("deploy-done"), false, "gap kept across a restart");
    }
    {
      let t = Date.parse("2026-12-08T00:00:00Z");
      const b = createBudget({ now: () => t });
      assert.equal(b.slack("seven_day", 7 * 86_400_000), undefined);
      b.rateLimit({ rateLimitType: "seven_day", utilization: 0.3, resetsAt: (t + 4.2 * 86_400_000) / 1000 });
      assert.equal(Math.round(b.slack("seven_day", 7 * 86_400_000) ?? NaN), 10); // 40% through, 30% used
      t += 10 * 86_400_000;
      assert.equal(Math.round(b.slack("seven_day", 7 * 86_400_000) ?? NaN), 70);
    }
    {
      // Trend forecast: 1%p per hour over the last readings, 10h to reset → about 10%p more; uneven past days do not matter.
      let t = Date.parse("2026-12-08T00:00:00Z");
      const reset = t + 13 * 3_600_000;
      const b = createBudget({ now: () => t });
      assert.equal(b.forecast("seven_day"), undefined);
      for (let h = 0; h <= 3; h++) {
        b.rateLimit({ rateLimitType: "seven_day", utilization: 0.5 + h / 100, resetsAt: reset / 1000 });
        if (h < 3) t += 3_600_000;
      }
      assert.equal(Math.round(b.forecast("seven_day") ?? NaN), 63);
      assert.match(b.line("s", undefined) ?? "", /trend → 63% at reset/);
      // A new window clears the history.
      b.rateLimit({ rateLimitType: "seven_day", utilization: 0.01, resetsAt: (reset + 7 * 86_400_000) / 1000 });
      assert.equal(b.forecast("seven_day"), undefined);
    }
    {
      // web_read of a video: only public video urls go to the Gemini app, with native_youtube on and the url in the prompt.
      const { isYouTubeUrl, youtubeRead } = await import("../../src/research/youtube.ts");
      assert.ok(isYouTubeUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ") && isYouTubeUrl("https://youtu.be/dQw4w9WgXcQ") && isYouTubeUrl("https://youtube.com/shorts/dQw4w9WgXcQ"));
      assert.ok(!isYouTubeUrl("https://example.com/watch?v=x") && !isYouTubeUrl("https://www.youtube.com/@channel"));
      let sent: Record<string, unknown> | undefined;
      const fake = (async (_u: unknown, init?: { body?: string }) => { sent = JSON.parse(init?.body ?? "{}"); return new Response(JSON.stringify({ choices: [{ message: { content: "요약" } }] })); }) as unknown as typeof fetch;
      const r = await youtubeRead(fake, "https://youtu.be/dQw4w9WgXcQ");
      assert.equal(r.answer, "요약");
      assert.equal(sent?.["native_youtube"], true);
      assert.match(JSON.stringify(sent?.["messages"]), /youtu\.be\/dQw4w9WgXcQ/);
      await assert.rejects(youtubeRead(fake, "https://example.com/v"), /not a public YouTube/);
      await assert.rejects(youtubeRead(undefined, "https://youtu.be/dQw4w9WgXcQ"), /logged out/);
    }
    // Prepare: fires inside quiet hours (that is its point), never stale, never when mayTick says no, never when turned off.
    clock = Date.parse("2026-12-08T05:00:00+09:00");
    const prepares: Digest[] = [];
    allow = true;
    const dp = new Drive({ file: join(tmp, "drive", "prep.jsonl"), config, now: () => clock, due: () => {}, prepare: (dg) => prepares.push(dg), mayTick: () => allow, log: (m) => logs.push(m) });
    dp.tick();
    assert.equal(prepares.length, 0);
    clock = Date.parse("2026-12-08T05:30:00+09:00");
    dp.tick();
    assert.equal(prepares.length, 1);
    assert.equal(prepares[0]?.quietHours, true);
    clock = Date.parse("2026-12-09T09:00:00+09:00"); // missed by hours
    dp.tick();
    assert.equal(prepares.length, 1);
    allow = false;
    clock = Date.parse("2026-12-10T05:30:00+09:00");
    dp.tick();
    assert.equal(prepares.length, 1);
    allow = true;
    dp.configure({ ...config, prepareCron: "" });
    clock = Date.parse("2026-12-11T05:30:00+09:00");
    dp.tick();
    assert.equal(prepares.length, 1);
    dp.stop();

    // Routing: a Drive event without a thread opens one at the user's interface; with a thread it passes.
    const rule = driveRoute(() => ({ interface: "TelegramDM", address: 1 }));
    const ev = (threadId?: string) => ({ id: "e", type: "drive.tick", source: DRIVE_SOURCE, payload: {}, createdAt: "", ...(threadId === undefined ? {} : { threadId }) }) as Event;
    assert.deepEqual(rule.evaluate(ev()), { route: { newThread: { interface: "TelegramDM", address: 1 } } });
    assert.equal(rule.evaluate(ev("t1")), "pass");
    assert.equal(rule.evaluate({ ...ev(), source: "Scheduler" }), "pass");
    // drive.idle reuses the open idle thread; without one (or for other drive events) a new thread opens.
    let idleOpen: string | undefined = "idle1";
    const idleRule = driveRoute(() => ({ interface: "TelegramDM", address: 1 }), () => idleOpen);
    assert.deepEqual(idleRule.evaluate({ ...ev(), type: "drive.idle" }), { route: { thread: "idle1" } });
    assert.deepEqual(idleRule.evaluate(ev()), { route: { newThread: { interface: "TelegramDM", address: 1 } } });
    idleOpen = undefined;
    assert.deepEqual(idleRule.evaluate({ ...ev(), type: "drive.idle" }), { route: { newThread: { interface: "TelegramDM", address: 1 } } });
    // A reused idle thread gets the procedure and digest only when they changed; the clock alone is no change.
    const idleDigest = (now: string, age: number, what = "a") => ({ now, agenda: [{ id: "x", what, ageHours: age }], trust: {} }) as unknown as Digest;
    const sk = { skill: "s", procedure: "P" };
    const first = idlePayload({ quiet: false }, sk, idleDigest("t1", 1), undefined);
    assert.equal(first.procedure, "P");
    assert.deepEqual((first.digest as { agenda: unknown[] }).agenda.length, 1);
    const seenIdle = { procedure: "P", digestKey: digestKey(idleDigest("t1", 1)) };
    const again = idlePayload({ quiet: false }, sk, idleDigest("t2", 2), seenIdle);
    assert.match(String(again.procedure), /^unchanged/);
    assert.equal((again.digest as { now: string; unchanged?: string }).now, "t2");
    assert.ok((again.digest as { unchanged?: string }).unchanged !== undefined);
    const changed = idlePayload({ quiet: false }, { skill: "s", procedure: "P2" }, idleDigest("t3", 3, "b"), seenIdle);
    assert.equal(changed.procedure, "P2");
    assert.equal(((changed.digest as { agenda: { what: string }[] }).agenda[0] as { what: string }).what, "b");

    // Settings: defaults when absent, bad values named.
    assert.deepEqual(parseDrive("f", undefined), { enabled: true, tickCron: "10 9,13,18 * * 1-5", prepareCron: "30 5 * * 1-5", quietHours: [22, 9], dailyCap: 5 });
    assert.equal(parseDrive("f", { prepareCron: "" }).prepareCron, "");
    assert.throws(() => parseDrive("f", { prepareCron: "nope" }), /drive\.prepareCron/);
    assert.deepEqual(parseDrive("f", { dailyCap: 3 }).dailyCap, 3);
    assert.throws(() => parseDrive("f", { quietHours: [22] }), /drive\.quietHours/);
    assert.throws(() => parseDrive("f", { tickCron: "nope" }), /drive\.tickCron/);
    assert.throws(() => parseDrive("f", { dailyCap: -1 }), /drive\.dailyCap/);

    // Tools: the drive tools are offered with a drive and a thread, and a gate call reaches it.
    const names = toolCatalog({ tools: {} as AgentTools, deps: { drive: make() }, threadId: "t9" }).map((t) => t.name);
    for (const n of ["agenda_add", "agenda_assess", "agenda_list", "agenda_close", "initiative_gate", "initiative_log", "initiative_feedback", "drive_status"]) assert.ok(names.includes(n), n);
  }

  passed = true;
} finally {
  await finish(passed);
}
