import type { GhRunner } from "../sources/github.ts";
import { kstDate, type AddSpec, type Item, type ScrumStore } from "./store.ts";

/**
 * Collecting the board's work from where it lives: my open issues (jiraSync) and my open pull requests (prSync).
 * Both read and check everything first and touch the board only after every read succeeded: a cut-off or mismatched
 * answer would make cards look gone, so it stops instead. An issue card leaves only when the tracker says the work was
 * stopped ("Break"; whether done work leaves is the user's call); a PR only when GitHub says it was merged or closed.
 * Each returns the log lines it would have printed; [new] PR cards keep the original title for the agent to retitle.
 */

type Json = Record<string, unknown>;
/** One JQL search: { issues, nextPageToken? } as the tracker returns it. */
export type JiraSearch = (jql: string, fields: string[], max: number) => Promise<Json>;

export class SyncError extends Error {}

const MAIN_JQL = 'assignee = currentUser() AND status not in ("Dev Done", "In QA", "Done") AND resolution = Unresolved ORDER BY updated DESC';
const DEFECT_JQL = "assignee = currentUser() AND resolution = Unresolved AND issuetype in (Bug, Request) ORDER BY updated DESC";
/** Work stopped on the tracker: neither collected nor kept, deferred or not. It comes back by itself once reopened as mine. */
const isStopped = (row: Json | undefined): boolean => str(obj(obj(row?.["fields"])["status"])["name"])?.toLowerCase() === "break";
const LIMIT = 100;
const PR_MAX_AGE_DAYS = 30;

const obj = (v: unknown): Json => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const repoBase = (repo: string): string => repo.split("/").pop() ?? repo;

async function searchAll(search: JiraSearch, jql: string, fields: string[]): Promise<Json[]> {
  const res = await search(jql, fields, LIMIT);
  const issues = res["issues"];
  if (!Array.isArray(issues)) throw new SyncError(`이슈 검색 응답에 issues가 없어: ${jql}`);
  if (res["nextPageToken"] || issues.length >= LIMIT) throw new SyncError(`검색이 ${LIMIT}건에서 잘렸을 수 있어, 보드는 안 건드렸어: ${jql}`);
  return issues.map(obj);
}

async function byKeys(search: JiraSearch, keys: Iterable<string>, fields: string[], extra = "", expectAll = true): Promise<Json[]> {
  const all = [...new Set(keys)].sort();
  const out: Json[] = [];
  for (let i = 0; i < all.length; i += 50) {
    const chunk = all.slice(i, i + 50);
    const rows = await searchAll(search, `key in (${chunk.join(", ")})${extra}`, fields);
    if (expectAll && rows.length !== chunk.length) {
      const got = new Set(rows.map((r) => r["key"]));
      throw new SyncError(`요청 ${chunk.length}건에 응답 ${rows.length}건이야(없거나 권한 없는 키: ${chunk.filter((k) => !got.has(k)).join(", ") || "불명"}), 보드는 안 건드렸어`);
    }
    out.push(...rows);
  }
  return out;
}

/** My open issues onto today's board, then every issue card reconciled (status, topmost epic, type, sub-group); stopped ones removed. */
export async function jiraSync(store: ScrumStore, search: JiraSearch): Promise<string[]> {
  const log: string[] = [];
  const date = store.today();
  const fields = ["summary", "status", "parent", "issuetype"];
  const main = await searchAll(search, store.config("jira_main_jql") ?? MAIN_JQL, fields);
  const defect = await searchAll(search, store.config("jira_defect_jql") ?? DEFECT_JQL, fields);
  log.push(`[jira] 주 쿼리 ${main.length}건 · 결함 스윕 ${defect.length}건`);

  const board = store.load(date);
  const mainKeys = main.flatMap((r) => str(r["key"]) ?? []);
  const all = new Set([...board.flatMap((it) => str(it.data.jira_key) ?? []), ...mainKeys, ...defect.flatMap((r) => str(r["key"]) ?? [])]);
  const rec = await byKeys(search, all, [...fields, "assignee"]);
  const live = new Map(rec.map((r) => [String(r["key"]), r]));

  // Whose card it is goes by account id only: display names collide and change.
  const accountId = mainKeys.map((k) => str(obj(obj(live.get(k)?.["fields"])["assignee"])["accountId"])).find(Boolean);
  const mine = accountId ? undefined : new Set((await byKeys(search, all, ["summary"], " AND assignee = currentUser()", false)).map((r) => String(r["key"])));

  // Climb parents up to the topmost epic (an issue without a parent), three rounds at most.
  const parentOf = new Map<string, string | undefined>();
  const summaryOf = new Map<string, string | undefined>();
  const absorb = (rows: Json[]) => {
    for (const r of rows) {
      const f = obj(r["fields"]);
      summaryOf.set(String(r["key"]), str(f["summary"]));
      parentOf.set(String(r["key"]), str(obj(f["parent"])["key"]));
    }
  };
  absorb(rec);
  for (let round = 0; round < 3; round++) {
    const need = [...parentOf.values()].filter((p): p is string => p !== undefined && !parentOf.has(p));
    if (need.length === 0) break;
    absorb(await byKeys(search, need, ["summary", "parent", "issuetype"]));
  }
  const warned = new Set<string>();
  const topmost = (key: string): { key?: string; summary?: string } => {
    let cur = parentOf.get(key);
    const seen = new Set<string>();
    while (cur && parentOf.get(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = parentOf.get(cur);
    }
    if (cur && !parentOf.has(cur) && !warned.has(cur)) {
      warned.add(cur);
      log.push(`[warn] ${key}: 부모 체인을 끝까지 못 올라가 ${cur}를 최상위로 봤어`);
    }
    return cur ? { key: cur, ...(summaryOf.get(cur) ? { summary: summaryOf.get(cur) } : {}) } : {};
  };

  // ── from here the board changes ──
  const prefix = store.keyPattern().source;
  const stripKey = (s: string): string => s.replace(new RegExp(`^\\s*${prefix}\\s*[:\\-–]?\\s*`), "").trim();
  const added = new Set<string>();
  for (const r of [...main, ...defect]) {
    const k = String(r["key"]);
    if (added.has(k) || isStopped(r)) continue;
    added.add(k);
    const f = obj(r["fields"]);
    const epic = topmost(k);
    const line = store.addOne({ type: "sole-work", title: stripKey(str(f["summary"]) ?? ""), source: "jira", data: { jira_key: k, ...(epic.key ? { epic_key: epic.key } : {}), ...(epic.summary ? { epic_summary: epic.summary } : {}), ...(str(obj(f["status"])["name"]) ? { status: str(obj(f["status"])["name"]) } : {}), ...(str(obj(f["issuetype"])["name"]) ? { issuetype: str(obj(f["issuetype"])["name"]) } : {}) } }, board, date);
    if (!line.startsWith("[skip")) log.push(line);
  }

  let changed = 0;
  const subgroups = store.subgroups(date);
  const stopped = new Set<string>();
  for (const it of board) {
    const k = str(it.data.jira_key);
    const row = k ? live.get(k) : undefined;
    if (!k || !row) continue;
    // A PR card linked to the issue follows its PR's state, and what the user finished today stays in today's copy.
    if (isStopped(row) && it.data["repo"] === undefined && !it.done) {
      stopped.add(it.id);
      log.push(`[removed] ${k} Break: ${it.title}`);
      continue;
    }
    const f = obj(row["fields"]);
    const status = str(obj(f["status"])["name"]);
    if (status && it.data.status !== status) {
      log.push(`[status] ${k}: ${it.data.status ?? "(없음)"} → ${status}`);
      it.data.status = status;
      changed++;
    }
    if (String(it.data.status ?? "").toLowerCase() === "done" && !it.done) log.push(`[done] ${k}: ${it.title} — 완료 상태라 지울지 확인`);
    // A card's epic follows the tracker: a card moved to another epic must not keep its old node.
    const epic = topmost(k);
    if (epic.key && it.data.epic_key !== epic.key) {
      log.push(`[epic] ${k}: ${it.data.epic_key ?? "(없음)"} → ${epic.key}`);
      it.data.epic_key = epic.key;
      if (epic.summary) it.data["epic_summary"] = epic.summary;
      store.applyNode(it);
      changed++;
    }
    const summary = str(f["summary"]);
    // A PR card linked to the issue keeps its own title, and a card drops the bracket labels its node already says; neither is drift.
    const bare = (s: string) => s.replace(/\[[^\]]*\]/g, " ").replace(/\s+/g, " ").trim();
    if (summary && it.data["repo"] === undefined && bare(summary) !== bare(it.title)) log.push(`[title-drift] ${k}: 카드 '${it.title}' ≠ 이슈 '${summary}'`);
    const itype = str(obj(f["issuetype"])["name"]);
    if (itype && !it.data.issuetype) it.data.issuetype = itype;
    const label = store.autoSubgroup(it, subgroups);
    if (label) {
      changed++;
      log.push(`[subgroup] ${k}: → ${label}`);
    }
    const acc = str(obj(f["assignee"])["accountId"]);
    const isMine = accountId ? acc === accountId : mine?.has(k);
    if (isMine === false) log.push(`[unassigned] ${k}: 담당이 넘어갔어(대개 검수 중, 제거 신호 아님)`);
  }

  // An unregistered epic is only reported: its display name is the user's to choose, not made up here.
  const known = store.epicNames();
  const epics = new Map<string, string | undefined>();
  for (const k of live.keys()) {
    const e = topmost(k);
    if (e.key) epics.set(e.key, e.summary);
  }
  for (const [ek, es] of [...epics].sort()) if (!known.has(ek)) log.push(`[unregistered-epic] ${ek} | ${es ?? "(요약 없음)"}`);

  const kept = board.filter((it) => !stopped.has(it.id));
  store.save(date, kept);
  log.push(`[jira-sync] 보드 ${kept.length}건 · 재조정 ${changed}건 갱신 · 제거 ${stopped.size}`);
  return log;
}

async function gh(run: GhRunner, args: string[]): Promise<unknown> {
  const res = await run(args);
  if (res.code !== 0) throw new SyncError(`gh ${args.slice(0, 3).join(" ")} 실패: ${(res.stderr || res.stdout).trim().slice(0, 300)}`);
  try {
    return JSON.parse(res.stdout);
  } catch {
    throw new SyncError(`gh ${args.slice(0, 3).join(" ")} 응답을 못 읽었어`);
  }
}

/** The issue key in a branch name (feature/abc-123-x → ABC-123), for the agent to confirm before link. */
export function branchKey(store: ScrumStore, branch: string): string | undefined {
  return store.keyPattern("i").exec(branch.replace(/[_/]/g, " "))?.[0]?.toUpperCase();
}

/** My open PRs in the allowed repos onto the board: new ones added, merged or closed ones (and closed issues) removed, draft/title refreshed. */
export async function prSync(store: ScrumStore, run: GhRunner): Promise<string[]> {
  const log: string[] = [];
  const date = store.today();
  const allow = [...new Set(store.table("prAllow").map((r) => (r["Repo"] ?? "").trim()).filter(Boolean))].sort();
  if (allow.length === 0) throw new SyncError("PR을 찾을 저장소 표(pr-allow-list)가 비어 있어");
  const found: Json[] = [];
  for (const entry of allow) {
    const scope = entry.endsWith("/*") ? ["--owner", entry.slice(0, -2)] : ["--repo", entry];
    const part = await gh(run, ["search", "prs", "--author", "@me", "--state", "open", ...scope, "--json", "number,title,isDraft,repository,updatedAt", "--sort", "updated", "--order", "desc", "--limit", String(LIMIT)]);
    if (!Array.isArray(part)) throw new SyncError(`gh search prs 응답이 배열이 아니야 (${entry})`);
    if (part.length >= LIMIT) throw new SyncError(`${entry}에서 PR이 ${LIMIT}건에서 잘렸을 수 있어, 보드는 안 건드렸어`);
    found.push(...part.map(obj));
  }
  const live = new Map<string, Json & { repo: string }>();
  for (const r of found) {
    const repo = str(obj(r["repository"])["nameWithOwner"]);
    if (!repo || typeof r["number"] !== "number") continue;
    live.set(`${repo}#${r["number"]}`, { ...r, repo });
  }
  log.push(`[pr] 열린 PR ${live.size}건 (기준일 ${date})`);

  const items = store.load(date);
  const board = new Map<string, Item>();
  for (const it of items) if (it.data.repo && it.data.pr_number !== undefined && !board.has(`${it.data.repo}#${it.data.pr_number}`)) board.set(`${it.data.repo}#${it.data.pr_number}`, it);

  // On the board but not found: merged or closed maybe; only the PR's live state decides.
  const drop = new Set<string>();
  for (const [key, it] of board) {
    if (live.has(key)) continue;
    const view = obj(await gh(run, ["pr", "view", String(it.data.pr_number), "--repo", String(it.data.repo), "--json", "state,isDraft,title"]));
    const state = str(view["state"]);
    if (state === "MERGED" || state === "CLOSED") {
      drop.add(it.id);
      log.push(`[removed] ${repoBase(String(it.data.repo))}#${it.data.pr_number} ${state}: ${it.title}`);
    } else log.push(`[keep] ${repoBase(String(it.data.repo))}#${it.data.pr_number} ${state ?? "?"}: ${it.title}`);
  }
  // Issue cards: carryover copies them every day, so a closed issue leaves only here.
  for (const it of items) {
    const num = it.data["issue_number"];
    if (!it.data.repo || num === undefined || num === null || it.data.pr_number !== undefined) continue;
    const view = obj(await gh(run, ["issue", "view", String(num), "--repo", it.data.repo, "--json", "state"]));
    if (view["state"] === "CLOSED") {
      drop.add(it.id);
      log.push(`[removed] ${repoBase(it.data.repo)}#${String(num)} issue CLOSED: ${it.title}`);
    }
  }

  let refreshed = 0;
  for (const [key, it] of board) {
    const r = live.get(key);
    if (!r) continue;
    const changes: string[] = [];
    if (it.data.draft !== r["isDraft"]) {
      changes.push(`draft:${String(it.data.draft)}→${String(r["isDraft"])}`);
      it.data.draft = Boolean(r["isDraft"]);
    }
    if (it.data["title"] !== r["title"]) {
      changes.push(`title→${String(r["title"])}`);
      it.data["title"] = r["title"];
    }
    if (changes.length) {
      refreshed++;
      log.push(`[refresh] ${repoBase(r.repo)}#${String(r["number"])} ${changes.join(" ")}`);
    }
  }

  const specs: AddSpec[] = [];
  for (const [key, r] of live) {
    if (board.has(key)) continue;
    const num = r["number"] as number;
    const updated = str(r["updatedAt"]);
    const age = updated ? Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${kstDate(Date.parse(updated))}T00:00:00Z`)) / 86_400_000) : 0;
    if (age > PR_MAX_AGE_DAYS) {
      log.push(`[skip] ${repoBase(r.repo)}#${num} ${age}일 전 갱신: ${String(r["title"])}`);
      continue;
    }
    if (store.prSkipped(r.repo, num)) {
      log.push(`[skip] ${repoBase(r.repo)}#${num} skip-list: ${String(r["title"])}`);
      continue;
    }
    const branch = str(obj(await gh(run, ["pr", "view", String(num), "--repo", r.repo, "--json", "headRefName"]))["headRefName"]);
    const bk = branch ? branchKey(store, branch) : undefined;
    specs.push({ type: "sole-work", title: String(r["title"] ?? ""), source: "pr", group: null, data: { title: r["title"], repo: r.repo, draft: Boolean(r["isDraft"]), pr_number: num, ...(branch ? { branch } : {}), ...(bk ? { branch_jira_key: bk } : {}) } });
    log.push(`[new] ${repoBase(r.repo)}#${num}${r["isDraft"] ? " (draft)" : ""} ${branch ?? "?"}${bk ? ` (브랜치 키 ${bk}, 요약 확인 뒤 link)` : ""}: ${String(r["title"])}`);
  }

  const kept = items.filter((it) => !drop.has(it.id));
  let added = 0;
  for (const spec of specs) {
    const msg = store.addOne(spec, kept, date);
    if (msg.startsWith("[추가]")) added++;
    else log.push(msg);
  }
  store.save(date, kept);
  log.push(`[pr-sync] 신규 ${added}/${specs.length} · 제거 ${drop.size} · 갱신 ${refreshed} · 보드 ${kept.length}건`);
  return log;
}

/** Both collections, Jira first (a PR card then finds its issue's epic on the next run). A failed half is reported, not thrown, so the other still runs. */
export async function syncAll(store: ScrumStore, deps: { search?: JiraSearch; gh?: GhRunner }): Promise<string[]> {
  const out: string[] = [];
  const step = async (name: string, fn: () => Promise<string[]>) => {
    try {
      out.push(...(await fn()));
    } catch (error) {
      out.push(`error: ${name} — ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  if (deps.search) await step("이슈 수집", () => jiraSync(store, deps.search as JiraSearch));
  if (deps.gh) await step("PR 수집", () => prSync(store, deps.gh as GhRunner));
  return out;
}
