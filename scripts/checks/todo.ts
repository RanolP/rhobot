// Checks: to-dos with loose times (src/todo). Run alone: node scripts/checks/todo.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { OkfMemory } from "../../src/memory/okf.ts";
import { addTodo, calendarReader, parseEvents, setTodoWhen, TodoNudger, userTodos } from "../../src/todo/todos.ts";
import { formatWhen, isNow, isPast, nudgeAt, parseWhen, readWhen, stretches, toTomorrow, wall, whenLabel } from "../../src/todo/when.ts";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  // Sunday 2026-12-27, 14:00 in Seoul.
  const ms = Date.parse("2026-12-27T14:00:00+09:00");
  const now = wall(ms);

  // Regression caught: a loose time comes out sharper than it was said (an end or a minute made up), or the title loses words.
  const reads: [string, string | undefined, string, string?][] = [
    ["대충 3시쯤 병원", "2026-12-27T15:00~", "병원", "오늘 오후 3시쯤"],
    ["내일 대충 3시쯤 병원", "2026-12-28T15:00~", "병원", "내일 오후 3시쯤"],
    ["내일 병원 3시쯤", "2026-12-28T15:00~", "병원"],
    ["3시부터인데 언제 끝날지 모름 회식", "2026-12-27T15:00/..", "회식", "오늘 오후 3시부터, 끝은 몰라"],
    ["3시부터 회식 끝은 몰라", "2026-12-27T15:00/..", "회식"],
    ["오후 7시까지 대충 뭔가 하기", "../2026-12-27T19:00", "대충 뭔가 하기", "오늘 오후 7시까지"],
    ["금요일 9시~6시 근무", "2027-01-01T09:00/2027-01-01T18:00", "근무", "1/1(금) 오전 9시~오후 6시"],
    ["내일 3~5시쯤 녹음", "2026-12-28T15:00/2026-12-28T17:00~", "녹음", "내일 오후 3시~5시쯤"],
    ["오전 3시~5시 점검", "2026-12-28T03:00/2026-12-28T05:00", "점검"],
    ["내일 오후에 청소", "2026-12-28T15:00~3h", "청소", "내일 오후 12시~6시 사이"],
    ["저녁에 마라탕 먹기", "2026-12-27T19:30~90m", "마라탕 먹기"],
    ["12/29 08:59까지 체험 해지", "../2026-12-29T08:59", "체험 해지", "모레 오전 8시 59분까지"],
    ["1월 3일 여행", "2027-01-03", "여행", "1/3(일) 중"],
    ["이번 주까지 보고서", "../2026-12-27", "보고서"],
    ["다음 주쯤 치과", "2026-12-31~3d", "치과", "내일~1/3(일) 사이"],
    ["다음 주 화요일 1시 반 상담", "2026-12-29T13:30", "상담", "모레 오후 1시 30분"],
    ["밤 12시까지 제출", "../2026-12-28T00:00", "제출"],
    // Said at 14:00: 10시 is tonight, 1시 is gone and so tomorrow's.
    ["10시 통화", "2026-12-27T22:00", "통화"],
    ["1시쯤 점심", "2026-12-28T13:00~", "점심"],
    // Not times.
    ["저녁 먹기", undefined, "저녁 먹기"],
    ["3시간 걷기", undefined, "3시간 걷기"],
    ["책 3일 동안 읽기", undefined, "책 3일 동안 읽기"],
    ["우유 사기", undefined, "우유 사기"],
  ];
  for (const [text, when, title, label] of reads) {
    const read = readWhen(text, ms);
    assert.deepEqual([read.when && formatWhen(read.when), read.title], [when, title], text);
    if (label !== undefined) assert.equal(whenLabel(read.when!, now), label, text);
    // What is shown can be typed back: the edit box starts from the label.
    if (read.when && !("at" in read.when && (read.when.at.about ?? 0) > 60)) assert.equal(formatWhen(readWhen(whenLabel(read.when, now), ms).when!), when, `${text}: ${whenLabel(read.when, now)}`);
  }
  for (const text of ["2026-12-28T15:00~", "2026-12-28~", "../2026-12-28", "2026-12-28T15:00~45m/..", "2026-12-28/2026-12-30"]) assert.equal(formatWhen(parseWhen(text)!), text);
  for (const bad of ["", "3시", "2026-02-30", "2026-12-28T25:00", "../..", "2026-12-29/2026-12-27", "a/b/c"]) assert.equal(parseWhen(bad), undefined, bad);

  const of = (t: string) => parseWhen(t)!;
  const at = (iso: string) => wall(Date.parse(`${iso}:00+09:00`));
  assert.deepEqual(stretches(of("2026-12-28T15:00~/2026-12-28T17:00~")).map((s) => [s.kind, s.to - s.from]), [["maybe", 60], ["sure", 60], ["maybe", 60]]);
  assert.deepEqual(stretches(of("2026-12-28T15:00/..")), [{ from: at("2026-12-28T15:00"), to: at("2026-12-29T00:00"), kind: "open" }]);
  assert.equal(isPast(of("2026-12-27T13:00/.."), now), false, "no known end: not over an hour later");
  assert.equal(isPast(of("../2026-12-27T13:59"), now), true);
  // Regression caught: what can be done now is not in front, or a bare day, a later hour or another day's limit is.
  const current = ["2026-12-27T14:30~", "2026-12-27T13:00/..", "../2026-12-27T19:00", "../2026-12-28T00:00", "2026-12-27T15:00~3h"];
  const notYet = ["2026-12-27", "2026-12-27/2026-12-29", "2026-12-27T15:00", "../2026-12-28T19:00", "../2026-12-27T13:59", "2026-12-26T20:00/.."];
  assert.deepEqual([...current, ...notYet].filter((t) => isNow(of(t), now)), current);
  assert.equal(formatWhen(toTomorrow(of("2026-12-25T15:00~/2026-12-25T17:00"), now)), "2026-12-28T15:00~/2026-12-28T17:00");
  assert.equal(nudgeAt(of("2026-12-28T15:00~")), at("2026-12-28T14:30"));
  assert.equal(nudgeAt(of("../2026-12-28T19:00")), at("2026-12-28T17:00"));
  assert.equal(nudgeAt(of("../2026-12-29T08:59")), at("2026-12-28T21:00"), "a morning limit is told the evening before");

  // Regression caught: the time is lost when the note's other fields change, or an undated to-do jumps the queue.
  const memory = new OkfMemory(join(tmp, "todo-memory"));
  const loose = addTodo(memory, "병원 가기", "2026-12-27T15:00~");
  addTodo(memory, "아무 때나", undefined);
  assert.equal(addTodo(memory, "병원 가기", undefined), "todo/병원-가기-2.md");
  assert.deepEqual(userTodos(memory).map((t) => t.when), ["2026-12-27T15:00~", undefined, undefined]);
  memory.retitle(loose, "치과 가기");
  assert.equal(userTodos(memory)[0]?.title, "치과 가기");
  assert.equal(setTodoWhen(memory, "todo/none.md", undefined), false);

  // Regression caught: a nudge repeats after a restart, comes for a to-do just written, or is lost when it could not be sent.
  const kept = new Map<string, { seen: number; told?: true }>();
  const said: string[] = [];
  let up = false;
  const nudger = () => new TodoNudger({ todos: () => userTodos(memory), kept, say: (text) => up && said.push(text) > 0 });
  const minute = (hm: string) => Date.parse(`2026-12-27T${hm}:00+09:00`);
  nudger().run(minute("14:00"));
  nudger().run(minute("14:30"));
  up = true;
  nudger().run(minute("14:31"));
  nudger().run(minute("14:32"));
  assert.deepEqual(said, ["<b>오늘 오후 3시쯤</b> 치과 가기"]);
  assert.equal(setTodoWhen(memory, loose, "2026-12-27T14:40"), true);
  nudger().run(minute("14:33"));
  nudger().run(minute("14:34"));
  assert.equal(said.length, 1, "set after its moment to speak");
  setTodoWhen(memory, loose, undefined);
  assert.equal(userTodos(memory).some((t) => t.when !== undefined), false);

  const answer = (rows: unknown) => ({ content: [{ type: "text", text: JSON.stringify(rows) }] });
  const rows = [
    { title: "배송", start: "2026-12-26T00:00:00", duration: "P16D", isAllDay: true },
    { title: "모임", start: "2026-12-27T17:00:00", duration: "PT1H30M", timeZone: "Asia/Seoul", participants: [] },
    { title: "마감", start: "2026-12-29T23:59:00", duration: "PT1M", timeZone: "Asia/Seoul" },
    { title: "해외", start: "2026-12-28T09:00:00", duration: "PT1H", timeZone: "America/New_York" },
    { title: "깨진 모임", start: "2026-12-27T20:00:00", duration: "PT3H", participants: [{ status: "declined", roles: { owner: true } }] },
  ];
  assert.deepEqual(parseEvents(answer(rows))?.map((e) => e.when), ["2026-12-26/2027-01-10", "2026-12-27T17:00/2026-12-27T18:30", "2026-12-29T23:59", "2026-12-28T23:00/2026-12-29T00:00"]);
  assert.equal(parseEvents({ isError: true }), undefined);
  // A failed read keeps what was there; within ttl nothing is asked again.
  let calls = 0;
  let clock = ms;
  const calendar = calendarReader(async () => (calls++ === 0 ? answer(rows) : { isError: true }), { now: () => clock });
  assert.deepEqual(calendar(), []);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(calendar().length, 4);
  assert.equal(calls, 1);
  clock += 11 * 60_000;
  calendar();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual([calls, calendar().length], [2, 4]);
  passed = true;
} finally {
  await finish(passed);
}
