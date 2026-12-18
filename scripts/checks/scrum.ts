// Checks: scrum (src/scrum/store.ts, the daily scrum board). Run alone: node scripts/checks/scrum.ts.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ScrumStore, idxToLetters, parseTable, workdaysBetween, type Item } from "../../src/scrum/store.ts";
import { tmp, finish } from "./fixture.ts";

let passed = false;
try {
  const memoryDir = join(tmp, "scrum-memory");
  const note = (path: string, table: string) => {
    mkdirSync(join(memoryDir, path, ".."), { recursive: true });
    writeFileSync(join(memoryDir, path), `---\ntype: note\n---\n\nintro\n\n${table}\n\nafter | not a table\n`);
  };
  note("work/scrum/config.md", "| Key | Value |\n|---|---|\n| key_prefix | ACME |\n| tracker_url | https://tracker.example/ |\n| user_email | me@example.com |\n| user_nick | me |\n| team_emails | team@example.com |");
  note("work/scrum/repo-nodes.md", "| Repo | Node |\n|---|---|\n| infra-a | 인프라 |\n| infra-b | 인프라 |");
  note("work/scrum/epic-names.md", "| Epic Key | 요약 (재사용) |\n|---|---|\n| ACME-1 | 새 구조 |");
  note("work/scrum/jira-skip-list.md", "| Key | 이유 |\n|---|---|\n| ACME-99 | 남의 일 |");
  note("work/scrum/jira-defer-list.md", "| Key | Unblock 조건 |\n|---|---|\n| ACME-50 | 스쿼드 시작 전까진 |");
  note("work/scrum/pr-allow-list.md", "| Repo |\n|---|\n| org/* |");
  note("work/scrum/pr-skip-list.md", "| Repo | Number |\n|---|---|\n| web | 7 |");
  note("work/scrum/pr-defer-list.md", "| Repo | Number |\n|---|---|\n| web | 8 |");
  note("work/scrum/calendar-skip-list.md", "| Keyword |\n|---|\n| 점심 |");

  // Tables: the first table of a note by header name; a cell's code ticks dropped.
  assert.deepEqual(parseTable("x\n| A | B |\n|:-:|---|\n| `1` | 2 |\n\n| C |\n| 3 |"), [{ A: "1", B: "2" }]);
  // Letters: bijective base-26 (no #N fallback).
  assert.deepEqual([0, 25, 26, 51, 52, 701, 702].map(idxToLetters), ["a", "z", "aa", "az", "ba", "zz", "aaa"]);
  assert.equal(workdaysBetween("2026-12-11", "2026-12-14"), 1); // Fri → Mon: one workday
  assert.equal(workdaysBetween("2026-12-14", "2026-12-11"), 0);

  let now = Date.parse("2026-12-14T00:30:00Z"); // Monday 09:30 KST
  const s = new ScrumStore({ dir: join(tmp, "scrum"), memoryDir, now: () => now });
  assert.equal(s.today(), "2026-12-14");

  // Adding: a bare key or empty title is refused; identity (PR, issue key) dedups whatever the title; tables apply.
  const added = s.addBatch([
    { title: "ACME-3", data: { jira_key: "ACME-3" } },
    { title: "", data: {} },
    { title: "로그인 고치기", data: { jira_key: "ACME-3", epic_key: "ACME-1" } },
    { title: "로그인 다시", data: { jira_key: "ACME-3" } },
    { title: "남의 카드", data: { jira_key: "ACME-99" } },
    { title: "막힌 카드", data: { jira_key: "ACME-50" } },
    { title: "Fix web", source: "pr", data: { repo: "org/web", pr_number: 1 } },
    { title: "Fix web", source: "pr", data: { repo: "org/app", pr_number: 2 } }, // same title, another PR: both stay
    { title: "skip pr", source: "pr", data: { repo: "org/web", pr_number: 7 } },
    { title: "outside pr", source: "pr", data: { repo: "other/x", pr_number: 3 } },
    { title: "deferred pr", source: "pr", data: { repo: "org/web", pr_number: 8 } },
    { title: "infra pr", source: "pr", data: { repo: "org/infra-a", pr_number: 4 } },
    { type: "meeting", title: "주간 미팅 10:00", source: "calendar", data: { time: "10:00", calendar: "team", attendees: ["me@example.com"] } },
    { type: "meeting", title: "남의 미팅 11:00", source: "calendar", data: { time: "11:00", calendar: "team", attendees: ["x@example.com"] } },
    { type: "meeting", title: "점심 12:00", source: "calendar", data: { time: "12:00", calendar: "primary" } },
  ]);
  assert.match(added[0]!, /^error:/);
  assert.match(added[1]!, /^error:/);
  assert.match(added[3]!, /\[skip\] 중복\(ACME-3\)/);
  assert.match(added[4]!, /\[skip-list\]/);
  assert.match(added[5]!, /\[오늘 보류\]/);
  assert.match(added[7]!, /^\[추가\]/);
  assert.match(added[8]!, /\[skip-list\]/);
  assert.match(added[9]!, /\[skip-list\]/);
  assert.match(added[10]!, /\[오늘 보류\]/);
  assert.match(added[13]!, /\[exclude\]/);
  assert.match(added[14]!, /\[skip-list\]/);

  let board = s.build();
  const names = board.nodes.map((n) => n.name);
  assert.deepEqual(names, ["보류", "미팅", "ACME-1: 새 구조", "인프라", "기타"]); // 보류 → 미팅 → nodes → 기타; repo table fills a node
  const letterOf = (title: string) => board.nodes.flatMap((n) => n.rows).find((r) => r.text.includes(title))!.id;
  const login = letterOf("로그인 고치기");
  assert.match(board.text, /ACME-3: 로그인 고치기/);

  // Letters stay with their entity all day: removing one never shifts the rest and its letter is not reissued.
  const infra = letterOf("infra pr");
  s.remove([letterOf("Fix web")]);
  s.addBatch([{ title: "새 할 일" }]);
  board = s.build();
  assert.equal(letterOf("로그인 고치기"), login);
  assert.equal(letterOf("infra pr"), infra);
  assert.notEqual(letterOf("새 할 일"), login);
  // rename keeps the letter; a title clash is refused
  assert.match(s.rename(login, "로그인 버그 고치기"), /^\[rename\]/);
  board = s.build();
  assert.equal(letterOf("로그인 버그 고치기"), login);
  assert.match(s.rename(login, "새 할 일"), /^error:/);

  // Order is its own layer: shift swaps neighbours inside a node, letters unchanged.
  s.addBatch([{ title: "가 일" }, { title: "나 일" }]);
  board = s.build();
  const ga = letterOf("가 일");
  const etc = () => s.build().nodes.find((n) => n.name === "기타")!.rows.map((r) => r.text);
  const before = etc();
  s.shift(ga, "down");
  const after = etc();
  assert.notDeepEqual(after, before);
  assert.equal(after.indexOf("가 일"), before.indexOf("가 일") + 1);
  board = s.build();
  assert.equal(letterOf("가 일"), ga);

  // Focus: header token focuses the group (submitted copy folds it); children picked one by one stay separate lines.
  s.subgroup([letterOf("가 일"), letterOf("나 일")], "잡일");
  board = s.build();
  const header = board.nodes.flatMap((n) => n.rows).find((r) => r.kind === "subgroup")!;
  assert.equal(header.count, 2);
  const kids = board.nodes.flatMap((n) => n.rows).filter((r) => r.depth === 1).map((r) => r.id);
  assert.deepEqual(kids, [`${header.id}.1`, `${header.id}.2`]);
  s.big3(kids);
  let clean = s.build(undefined, true).text;
  assert.match(clean, /- 가 일/);
  assert.match(clean, /- 나 일/);
  assert.doesNotMatch(clean, /잡일/);
  s.big3([header.id]);
  clean = s.build(undefined, true).text;
  assert.match(clean, /- 잡일/);
  assert.doesNotMatch(clean, /가 일/);
  assert.doesNotMatch(clean, /\(\w+\)|\+\+/); // no letters or markers in the submitted copy
  assert.match(clean, /주간 미팅 10:00/); // meetings always go
  assert.doesNotMatch(clean, /막힌 카드|보류/); // deferred work never goes
  s.big3([header.id, login]);
  assert.match(s.build(undefined, true).text, /\[\[ACME-1\]\(https:\/\/tracker\.example\/browse\/ACME-1\): 새 구조\]\n- \[ACME-3\]\(https:\/\/tracker\.example\/browse\/ACME-3\): 로그인 버그 고치기/);

  // Done: struck through, focus by construction, survives a re-pick of focus, not carried tomorrow.
  const newer = letterOf("새 할 일");
  s.done([newer]);
  s.big3([login]);
  board = s.build();
  const doneRow = board.nodes.flatMap((n) => n.rows).find((r) => r.id === newer)!;
  assert.equal(doneRow.done, true);
  assert.equal(doneRow.big3, true);
  assert.match(s.build(undefined, true).text, /~~새 할 일~~/);
  // a note sits outside the strikethrough
  s.note(newer, "리뷰 대기");
  assert.match(s.build(undefined, true).text, /~~새 할 일~~ — 리뷰 대기/);

  // Moving one child out of its group drops the link (a header must not draw in two nodes).
  board = s.build();
  const kid = board.nodes.flatMap((n) => n.rows).find((r) => r.depth === 1)!;
  s.move(kid.id, "다른 노드");
  board = s.build();
  assert.equal(board.nodes.find((n) => n.name === "다른 노드")!.rows[0]!.depth, 0);

  // Carryover across a gap (Mon → Thu): identity and first-seen date kept, meetings and done work stay behind,
  // focus resets, the defer table is applied again, a user's move survives.
  now = Date.parse("2026-12-17T00:30:00Z");
  assert.equal(s.hasToday(), false);
  assert.match(s.carryover(), /2026-12-14 → 2026-12-17/);
  assert.equal(s.hasToday(), true);
  const carried = s.load("2026-12-17");
  const mon = s.load("2026-12-14");
  const titles = carried.map((i) => i.title);
  assert.ok(!titles.includes("주간 미팅 10:00"));
  assert.ok(!titles.includes("새 할 일"));
  const loginCarried = carried.find((i) => i.title === "로그인 버그 고치기") as Item;
  assert.equal(loginCarried.id, mon.find((i) => i.title === "로그인 버그 고치기")!.id);
  assert.equal(loginCarried.data.origin_date, "2026-12-14");
  assert.equal(loginCarried.big3, false);
  assert.equal(carried.find((i) => i.title === "막힌 카드")!.deferred, true);
  assert.equal(carried.find((i) => i.title === kid.text.replace(/ \(cont.*$/, ""))!.data.node?.by, "user");
  board = s.build();
  assert.match(board.text, /로그인 버그 고치기 \(cont\. 3d\)/);
  assert.equal(board.nodes.flatMap((n) => n.rows)[0]!.id, "a"); // a new day starts letters at a
  assert.equal(s.carryover().includes("0개"), true); // a second run adds nothing
  const ids = JSON.parse(readFileSync(join(tmp, "scrum", "ids.json"), "utf8")) as { date: string };
  assert.equal(ids.date, "2026-12-17");

  passed = true;
} finally {
  await finish(passed);
}
