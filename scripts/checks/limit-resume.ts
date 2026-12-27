// Checks: when a turn cut by a usage limit goes on, and where. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { limitResumeAt, modelUnsupported, PLAN_WAIT, planLifted, RESUME_LEAD, resumeChain, resumeWaiting, transientExhausted } from "../../src/observers/limit-resume.ts";
import { usageResetAt } from "../../src/threads/gemini-app-usage.ts";
import { finish } from "../check-light.ts";

let passed = false;
try {
  {
    const now = Date.parse("2026-12-07T10:00:00Z");
    const reset = Date.parse("2026-12-07T12:00:00Z");
    assert.equal(limitResumeAt(new Error("agent run failed (error): network down"), [], now), undefined);
    assert.equal(limitResumeAt(new Error(`Claude AI usage limit reached|${reset / 1000}`), [], now), reset + 120_000);
    assert.equal(limitResumeAt(new Error("You've hit your limit"), [{ percent: 100, resetsAt: new Date(reset).toISOString() }, { percent: 40, resetsAt: "2026-12-09T00:00:00Z" }], now), reset + 120_000);
    assert.equal(limitResumeAt(new Error("usage limit reached"), [], now), now + 30 * 60_000);
    // Regression caught: the weekly wording was no known limit, so every turn it cut was dropped instead of resumed; and its
    // window still read 99% when it refused, so the reset was unknown and three short retries gave up days early.
    const weekly = new Error("agent run failed (success): You've hit your weekly limit · resets Dec 7 at 9pm (Asia/Seoul)");
    assert.equal(limitResumeAt(weekly, [{ type: "seven_day", percent: 99, resetsAt: new Date(reset).toISOString(), status: "allowed_warning" }, { type: "five_hour", percent: 20, resetsAt: "2026-12-07T14:00:00Z" }], now), reset + 120_000);
    // Regression caught: every event a long limit cuts gets its own resume, and all of them wake at the reset together.
    assert.equal(resumeWaiting([{ text: `${PLAN_WAIT}${RESUME_LEAD}(재시도 1/3). 끊긴 요청: x`, next: "2026-12-07T21:02:00+09:00" }]), true);
    assert.equal(resumeWaiting([{ text: "아침 정리", next: "2026-12-08T09:00:00+09:00" }]), false);
    assert.deepEqual(resumeChain(`schedule.fired: ${PLAN_WAIT}${RESUME_LEAD}(재시도 2/3). 끊긴 요청: code.done. recall로 그 요청과 직전 대화를 읽고`), { attempt: 2, original: "code.done" });
    // Regression caught: the user resets the plan early and the cut turns still wait for the old reset, days away.
    assert.equal(planLifted([{ percent: 1, status: "allowed" }]), true);
    assert.equal(planLifted([{ percent: 1, status: "allowed" }, { percent: 100, status: "rejected" }]), false);
    assert.equal(planLifted([{ percent: 99, status: "allowed_warning" }]), false);
    assert.equal(planLifted([]), false);
    // A model the account is not offered is no limit to wait out: it is set aside and the thread moves on.
    assert.equal(modelUnsupported(new Error("The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account.")), true);
    assert.equal(modelUnsupported(new Error("usage limit reached")), false);
    // A Gemini outage that outlasts its retries moves the thread off the model instead of dropping every new event on it.
    const outage = new Error("Gemini app 504: NATIVE_TURN_TIMEOUT Native response failed verification");
    const { attempt: outageAttempt } = resumeChain(`[실제 원인: 사용 한도가 아니라 모델 일시 오류 x] ${RESUME_LEAD}(재시도 2/2). 끊긴 요청: mail.received. recall로 그 요청과 직전 대화를 읽고, 이어서 처리해라.`);
    assert.equal(transientExhausted(outage, outageAttempt), true);
    assert.equal(transientExhausted(outage, 0), false);
    // A downgrade rejection repeats on every retry: the first one already moves the thread.
    assert.equal(transientExhausted(new Error("Gemini app 502: MODEL_DOWNGRADE_REJECTED Native response failed verification"), 0), true);
    assert.equal(transientExhausted(new Error("Gemini app 502: upstream unavailable"), 0), false);
    assert.equal(transientExhausted(new Error("usage limit reached"), 5), false);
    assert.equal(limitResumeAt(new Error("The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account."), [], now), undefined);
    // A Gemini app limit carries the usage report's reset, and never borrows Claude's windows.
    assert.equal(limitResumeAt(new Error(`Gemini app 429: NATIVE_QUOTA_EXHAUSTED (resets x)|${reset}`), [], now), reset + 120_000);
    assert.equal(limitResumeAt(new Error("Gemini app 429: NATIVE_QUOTA_EXHAUSTED"), [{ percent: 100, resetsAt: new Date(reset).toISOString() }], now), now + 30 * 60_000);
    // An unknown reset backs off per resume; a failed resume is read as a chain, not nested again.
    assert.equal(limitResumeAt(new Error("usage limit reached"), [], now, 2), now + 120 * 60_000);
    assert.deepEqual(resumeChain("webchat.message: 왜 멈추냐"), { attempt: 0, original: "webchat.message: 왜 멈추냐" });
    const once = `schedule.fired: ${RESUME_LEAD}(재시도 1/3). 끊긴 요청: webchat.message: 왜 멈추냐. recall로 그 요청과 직전 대화를 읽고, 이어서 처리해라.`;
    assert.deepEqual(resumeChain(once), { attempt: 1, original: "webchat.message: 왜 멈추냐" });
    // Resumes no longer nest, so the count comes from the number each one names.
    assert.deepEqual(resumeChain(once.replace("1/3", "3/3")), { attempt: 3, original: "webchat.message: 왜 멈추냐" });
    const nested = `schedule.fired: ${RESUME_LEAD}. 끊긴 요청: schedule.fired: ${RESUME_LEAD}. 끊긴 요청: webchat.message: 임베딩?. recall로 그 요청과 직전…. recall로 그 요청과 직전 대화를 읽고`;
    assert.deepEqual(resumeChain(nested), { attempt: 2, original: "webchat.message: 임베딩?" });
    const rows = [{ label: "Pro", percent: 100, refreshAt: new Date(reset).toISOString() }, { label: "Weekly", percent: 40, refreshAt: "2026-12-10T00:00:00Z" }, { label: "Old", percent: 100, refreshAt: "2026-12-07T09:00:00Z" }];
    assert.equal(usageResetAt(rows, now), reset);
    assert.equal(usageResetAt([{ label: "Weekly", percent: 40, refreshAt: "2026-12-10T00:00:00Z" }], now), undefined);
    // "Insufficient" refuses below 100%: the most-used pool binds, not the roomy weekly one.
    const short = [{ label: "Current", percent: 91, refreshAt: new Date(reset).toISOString() }, { label: "Weekly", percent: 13, refreshAt: "2026-12-10T00:00:00Z" }];
    assert.equal(usageResetAt(short, now, true), reset);
    assert.equal(usageResetAt(short, now), undefined);
  }
  passed = true;
} finally {
  await finish(passed);
}
