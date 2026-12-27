// Checks: the /status board and the frequency dial. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  // w6. Regression caught: the user's frequency dial does not move the daily cap, is lost on restart, or accepts a bad level.
  {
    const { Drive, DRIVE_DEFAULTS } = await import("../../src/drive/drive.ts");
    const file = join(tmp, "dial-drive.jsonl");
    const d = new Drive({ file, config: { ...DRIVE_DEFAULTS, dailyCap: 4 }, due: () => {} });
    assert.equal(d.dailyCap(), 4);
    assert.deepEqual(d.setDial(-1, "좀 덜 연락해"), { level: -1, dailyCap: 2 });
    assert.throws(() => d.setDial(3));
    const again = new Drive({ file, config: { ...DRIVE_DEFAULTS, dailyCap: 4 }, due: () => {} });
    assert.equal(again.dailyCap(), 2, "the dial survives a restart");
    again.setDial(-2);
    assert.equal(again.dailyCap(), 0);
    assert.equal((again.status() as { dial: number }).dial, -2);
  }

  // w5. Regression caught: the /status board loses the "너 필요한 거" count, leaks raw HTML from item text, or lists too much.
  {
    const { statusBoard } = await import("../../src/observers/status.ts");
    const agenda = Array.from({ length: 10 }, (_, i) => ({ id: `a${i}`, threadId: "t", drive: "closure", what: i === 0 ? "<b>x</b> & y" : `일 ${i}`, why: "", createdAt: 0, status: "open" })) as never[];
    const board = statusBoard({ agenda, tasks: [{ id: "t1", threadId: "t", title: "조사", at: 0 }], deploys: [{ id: "d", status: "awaiting-approval", reason: "의도 검사기", requestedAt: "", updatedAt: "" }], now: 5 * 60_000 });
    assert.ok(board.startsWith("<b>진행 중 1개, 너 필요한 거 1개</b>"), board);
    assert.ok(board.includes("&lt;b&gt;x&lt;/b&gt; &amp; y") && board.includes("의도 검사기") && board.includes("조사 <i>(5분째)</i>") && board.includes("외 2개"), board);
    assert.ok(statusBoard({ agenda: [], tasks: [], deploys: [], now: 0 }).includes("없어"));
    const coding = statusBoard({ agenda: [], tasks: [], deploys: [], code: [{ title: "헤더 <고침>", repo: "acme/web", state: "running", startedAt: new Date(0).toISOString(), activity: ["01:00:00 Bash pnpm test"], rounds: 1 }, { title: "끝난 일", repo: "acme/web", state: "done", startedAt: new Date(0).toISOString(), activity: [] }], now: 10 * 60_000 });
    assert.ok(coding.startsWith("<b>진행 중 1개") && coding.includes("헤더 &lt;고침&gt;") && coding.includes("10분째, 2회차") && coding.includes("Bash pnpm test") && !coding.includes("끝난 일"), coding);
    // The menu-button board carries the panel's 할 일: the user's to-dos, the questions waiting on them, someday wishes apart.
    const todo = statusBoard({ agenda: [], tasks: [], deploys: [], todos: { mine: [{ title: "택배 <반품>" }, { title: "언젠가 여행", someday: true }], asks: [{ question: "배포할까?\n세부" }] }, now: 0 });
    assert.ok(todo.includes("<b>내가 할 것 1개</b>\n• 택배 &lt;반품&gt;") && todo.includes("<b>답할 것 1개</b>\n• 배포할까?") && !todo.includes("세부") && todo.includes("<b>언젠가 1개</b>\n• 언젠가 여행") && !todo.includes("없어"), todo);
  }
  passed = true;
} finally {
  await finish(passed);
}
