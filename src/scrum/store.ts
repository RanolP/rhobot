import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The daily scrum board (ported from the operator's earlier scrum skill): one JSONL file a day of items and sub-groups,
 * display letters that stay put for the whole day, and one render (build) that both the text output and the panel view
 * read, so the two can never draw different trees.
 *
 * Work is one tree: each item hangs under a root node (its topmost epic, a repo's node, a label, or [기타]); deferred
 * items collapse into a synthetic [보류] node on top and meetings into [미팅]. Nothing private lives here: the issue key
 * prefix, tracker URL, repo nodes and every skip/defer/epic-name table are memory notes under work/scrum/ (TABLES).
 */

export type NodeRef = { key: string; by: "jira" | "repo" | "label" | "etc" | "user" };
export type ItemData = {
  [k: string]: unknown;
  node?: NodeRef;
  epic_key?: string;
  jira_key?: string;
  repo?: string;
  pr_number?: number;
  status?: string;
  issuetype?: string;
  draft?: boolean;
  order?: number;
  subgroup_id?: string;
  subgroup_manual?: boolean;
  origin_date?: string;
  time?: string | null;
  all_day?: boolean;
  calendar?: string;
  attendees?: string[];
  note?: string;
  work_state?: string;
  related?: string;
  group?: string;
};
export type Item = {
  id: string;
  created_at: number;
  type: "meeting" | "sole-work" | string;
  date: string;
  title: string;
  group: string | null;
  big3: boolean;
  deferred: boolean;
  done?: boolean;
  source: string;
  origin_source?: string;
  data: ItemData;
};
export type Subgroup = { type: "subgroup"; id: string; created_at: number; date: string; label: string; node: { key: string; by?: string }; big3?: boolean };
export type AddSpec = { type?: string; title?: string; group?: string | null; source?: string; data?: ItemData };
export type Row = { kind: "item" | "subgroup"; id: string; entity: string; depth: number; text: string; big3: boolean; deferred: boolean; done: boolean; url: string | null; count?: number; meta?: Record<string, unknown> };
export type BoardNode = { key: string; name: string; header: string; stats: string; rows: Row[] };
export type Board = { date: string; empty: boolean; text: string; nodes: BoardNode[] };

export const DEFER_KEY = "__defer__";
export const MEETING_KEY = "__meeting__";
export const ETC_KEY = "__etc__";
const RETENTION = 14;

/** Memory notes (relative to the memory dir) the board reads; each holds one markdown table. */
export const TABLES = {
  config: "work/scrum/config.md", // | Key | Value |: key_prefix, tracker_url, user_email, user_nick, team_emails (comma separated), import_repo, import_dir
  repoNodes: "work/scrum/repo-nodes.md", // | Repo | Node |
  epicNames: "work/scrum/epic-names.md", // | Epic Key | 요약 (재사용) |
  jiraSkip: "work/scrum/jira-skip-list.md", // | Key |
  jiraDefer: "work/scrum/jira-defer-list.md", // | Key | … | Unblock 조건 |
  prSkip: "work/scrum/pr-skip-list.md", // | Repo | Number |  (Number may be *)
  prDefer: "work/scrum/pr-defer-list.md", // | Repo | Number |
  prAllow: "work/scrum/pr-allow-list.md", // | Repo |  (owner/repo or owner/*)
  calendarSkip: "work/scrum/calendar-skip-list.md", // | Keyword |
  calendarInclude: "work/scrum/calendar-include-list.md", // | Keyword |
} as const;

/**
 * Moving in from the earlier board: when no board was kept here yet and config names import_repo (owner/name) and
 * import_dir (the folder of <date>.jsonl files there), the latest day is copied once, so carryover continues from it.
 * Returns what it did, or undefined when there was nothing to do.
 */
export async function importScrumOnce(store: ScrumStore, github: { read(repo: string, path: string): Promise<string> }): Promise<string | undefined> {
  const repo = store.config("import_repo");
  const dir = store.config("import_dir");
  if (store.hasBoards() || !repo || !dir) return undefined;
  const listing = await github.read(repo, dir);
  const latest = listing.split("\n").flatMap((l) => /^(\d{4}-\d{2}-\d{2})\.jsonl\b/.exec(l.trim())?.[1] ?? []).sort().pop();
  if (latest === undefined) return `nothing to import in ${dir}`;
  const rows = store.importDay(latest, await github.read(repo, `${dir}/${latest}.jsonl`));
  return `imported ${rows} rows of ${latest}`;
}

/** The first markdown table of text as rows keyed by header (column order may change). */
export function parseTable(text: string): Record<string, string>[] {
  let headers: string[] | undefined;
  const rows: Record<string, string>[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line.startsWith("|")) {
      if (headers !== undefined) break;
      continue;
    }
    const cells = line.replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
    if (cells.every((c) => c === "" || /^:?-+:?$/.test(c))) continue;
    if (headers === undefined) {
      headers = cells;
      continue;
    }
    rows.push(Object.fromEntries(headers.map((h, i) => [h, (cells[i] ?? "").replace(/^`|`$/g, "")])));
  }
  return rows;
}

const repoBase = (repo: string): string => repo.split("/").pop() ?? repo;

/** Bijective base-26: 0→a … 25→z, 26→aa … 701→zz, 702→aaa. */
export function idxToLetters(i: number): string {
  let n = i + 1;
  let s = "";
  while (n > 0) {
    const r = (n - 1) % 26;
    n = Math.floor((n - 1) / 26);
    s = String.fromCharCode(97 + r) + s;
  }
  return s;
}

export function kstDate(ms: number): string {
  return new Date(ms + 9 * 3_600_000).toISOString().slice(0, 10);
}

/** Workdays (Mon-Fri) after start up to and including end; 0 on a bad or reversed range. */
export function workdaysBetween(start: string, end: string): number {
  const s = Date.parse(`${start}T00:00:00Z`);
  const e = Date.parse(`${end}T00:00:00Z`);
  if (Number.isNaN(s) || Number.isNaN(e)) return 0;
  let days = 0;
  for (let d = s + 86_400_000; d <= e; d += 86_400_000) {
    const wd = new Date(d).getUTCDay();
    if (wd !== 0 && wd !== 6) days++;
  }
  return days;
}

export type ScrumStoreOptions = {
  /** Board files: <date>.jsonl and ids.json. */
  dir: string;
  /** The memory dir the TABLES notes live in. */
  memoryDir: string;
  now?: () => number;
};

type Ids = { date: string | null; letters: Record<string, string> };

export class ScrumStore {
  readonly #dir: string;
  readonly #memoryDir: string;
  readonly #now: () => number;
  readonly #tableCache = new Map<string, { sig: string; rows: Record<string, string>[] }>();
  /** Subgroups of the date last loaded; commands always load before they change and save them with the items. */
  readonly #subgroups = new Map<string, Subgroup[]>();

  constructor(options: ScrumStoreOptions) {
    this.#dir = options.dir;
    this.#memoryDir = options.memoryDir;
    this.#now = options.now ?? Date.now;
  }

  today(): string {
    return kstDate(this.#now());
  }

  // ── tables ──────────────────────────────────────────────────────────

  table(name: keyof typeof TABLES): Record<string, string>[] {
    const path = join(this.#memoryDir, TABLES[name]);
    let sig = "missing";
    try {
      const st = statSync(path);
      sig = `${st.mtimeMs}:${st.size}`;
    } catch {
      return [];
    }
    const hit = this.#tableCache.get(path);
    if (hit && hit.sig === sig) return hit.rows;
    const rows = parseTable(readFileSync(path, "utf8"));
    this.#tableCache.set(path, { sig, rows });
    return rows;
  }

  config(key: string): string | undefined {
    const row = this.table("config").find((r) => r["Key"] === key);
    const v = row?.["Value"]?.trim();
    return v === undefined || v === "" ? undefined : v;
  }

  /** The issue key pattern (e.g. ABC-123) from config key_prefix; a never-matching one until it is set. */
  keyPattern(flags = ""): RegExp {
    const prefix = this.config("key_prefix");
    return prefix ? new RegExp(`\\b${prefix.replace(/[^A-Za-z0-9]/g, "")}-\\d+\\b`, flags) : /(?!)/;
  }

  issueUrl(key: string): string {
    return `${(this.config("tracker_url") ?? "").replace(/\/+$/, "")}/browse/${key}`;
  }

  #set(name: keyof typeof TABLES, col: string): Set<string> {
    return new Set(this.table(name).map((r) => (r[col] ?? "").trim()).filter(Boolean));
  }

  #prPairs(name: "prSkip" | "prDefer"): Set<string> {
    return new Set(this.table(name).flatMap((r) => (r["Repo"] && r["Number"] ? [`${repoBase(r["Repo"])}#${r["Number"].trim()}`] : [])));
  }

  epicNames(): Map<string, string> {
    return new Map(this.table("epicNames").flatMap((r) => (r["Epic Key"] && r["요약 (재사용)"] ? [[r["Epic Key"], r["요약 (재사용)"]] as [string, string]] : [])));
  }

  repoNode(repo: string): string | undefined {
    const base = repoBase(repo);
    return this.table("repoNodes").find((r) => r["Repo"] && repoBase(r["Repo"]) === base)?.["Node"] || undefined;
  }

  prSkipped(repo: string | undefined, num: unknown): boolean {
    if (!repo || num === undefined || num === null) return false;
    const allow = this.#set("prAllow", "Repo");
    if (!allow.has(repo) && !allow.has(`${repo.split("/")[0]}/*`)) return true;
    const skip = this.#prPairs("prSkip");
    return skip.has(`${repoBase(repo)}#${String(num)}`) || skip.has(`${repoBase(repo)}#*`);
  }

  #autoDeferred(d: ItemData): boolean {
    if (d.jira_key && this.#set("jiraDefer", "Key").has(d.jira_key)) return true;
    return Boolean(d.repo && d.pr_number !== undefined && this.#prPairs("prDefer").has(`${repoBase(d.repo)}#${String(d.pr_number)}`));
  }

  /** My-meeting rule: whether a calendar event belongs on the board (others' meetings never reach the file). */
  calendarInclude(title: string, attendees: string[] | undefined, allDay: boolean, calendar: string | undefined): boolean {
    const people = attendees ?? [];
    const email = this.config("user_email") ?? "";
    const nick = (this.config("user_nick") ?? "").toLowerCase();
    const team = (this.config("team_emails") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    if (calendar === "las") return true;
    if (allDay) {
      if ((nick && title.toLowerCase().includes(nick)) || (email && people.includes(email))) return true;
      return [...this.#set("calendarInclude", "Keyword")].some((kw) => title.includes(kw));
    }
    if (calendar === "primary") return true;
    return (email !== "" && people.includes(email)) || team.some((e) => people.includes(e));
  }

  // ── files ───────────────────────────────────────────────────────────

  #path(date: string): string {
    return join(this.#dir, `${date}.jsonl`);
  }

  #write(path: string, body: string): void {
    mkdirSync(this.#dir, { recursive: true });
    writeFileSync(`${path}.tmp`, body);
    renameSync(`${path}.tmp`, path);
  }

  dates(): string[] {
    if (!existsSync(this.#dir)) return [];
    return readdirSync(this.#dir).flatMap((n) => (/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n) ? [n.slice(0, 10)] : [])).sort();
  }

  /** Items of date (sub-groups via subgroups(date)); rows from before ids existed are given one and saved once. */
  load(date: string): Item[] {
    const items: Item[] = [];
    const subgroups: Subgroup[] = [];
    const path = this.#path(date);
    if (existsSync(path)) {
      for (const line of readFileSync(path, "utf8").split("\n")) {
        if (line.trim() === "") continue;
        let row: Record<string, unknown>;
        try {
          row = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (row["type"] === "subgroup") {
          subgroups.push(row as Subgroup);
          continue;
        }
        const it = row as Item;
        it.data = (it.data ?? {}) as ItemData;
        delete it.data["epic_name"]; // display names come from the epic-names table only
        items.push(it);
      }
    }
    let changed = false;
    for (const it of items) {
      if (!it.id) {
        Object.assign(it, this.#entity());
        changed = true;
      }
      const label = it.data["subgroup"];
      if (typeof label === "string" && label) {
        delete it.data["subgroup"];
        it.data.subgroup_id = this.#findOrCreateSubgroup(subgroups, this.itemNode(it), label, date).id;
        changed = true;
      }
    }
    this.#subgroups.set(date, subgroups);
    if (changed) this.save(date, items);
    return items;
  }

  subgroups(date: string): Subgroup[] {
    if (!this.#subgroups.has(date)) this.load(date);
    return this.#subgroups.get(date) ?? [];
  }

  save(date: string, items: Item[]): void {
    const rows = [...items, ...(this.#subgroups.get(date) ?? [])].map((r) => JSON.stringify(r));
    this.#write(this.#path(date), rows.join("\n") + (rows.length ? "\n" : ""));
    const all = this.dates();
    for (const old of all.slice(0, Math.max(0, all.length - RETENTION))) unlinkSync(this.#path(old));
  }

  /** Whether today's board file exists (an emptied board still counts: carryover must not refill it). */
  hasToday(): boolean {
    return existsSync(this.#path(this.today()));
  }

  /** Whether any board was ever kept here. */
  hasBoards(): boolean {
    return this.dates().length > 0;
  }

  /** Raw import of one day's file (migration from the earlier board); validated line by line. */
  importDay(date: string, jsonl: string): number {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`bad date ${date}`);
    const lines = jsonl.split("\n").filter((l) => {
      try {
        return l.trim() !== "" && typeof JSON.parse(l) === "object";
      } catch {
        return false;
      }
    });
    this.#write(this.#path(date), lines.join("\n") + "\n");
    this.#subgroups.delete(date);
    return lines.length;
  }

  /**
   * Back-fills past boards from every <date>.jsonl under path (a folder, e.g. an attached zip unpacked, or one file).
   * A day that already has a board is left as it is, so nothing kept here is overwritten.
   */
  importFrom(path: string): string {
    if (!existsSync(path)) return `error: 없는 경로: ${path}`;
    const files = statSync(path).isDirectory() ? (readdirSync(path, { recursive: true }) as string[]).map((f) => join(path, f)) : [path];
    const have = new Set(this.dates());
    const added: string[] = [];
    const kept: string[] = [];
    let rows = 0;
    for (const f of files.sort()) {
      const date = /(?:^|\/)(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f)?.[1];
      if (date === undefined || !statSync(f).isFile()) continue;
      if (have.has(date)) {
        kept.push(date);
        continue;
      }
      rows += this.importDay(date, readFileSync(f, "utf8"));
      have.add(date);
      added.push(date);
    }
    if (added.length === 0 && kept.length === 0) return `error: ${path} 아래에 <날짜>.jsonl 파일이 없어`;
    return `${added.length}일치 가져옴(${rows}줄${added.length ? `, ${added[0]}~${added[added.length - 1]}` : ""})${kept.length ? `, 이미 있는 ${kept.length}일은 그대로 둠` : ""}`;
  }

  ids(): Ids {
    try {
      const d = JSON.parse(readFileSync(join(this.#dir, "ids.json"), "utf8")) as Partial<Ids>;
      if (d && typeof d.letters === "object" && d.letters !== null) return { date: d.date ?? null, letters: d.letters };
    } catch {
      // no map yet
    }
    return { date: null, letters: {} };
  }

  #saveIds(ids: Ids): void {
    const body = JSON.stringify(ids, null, 2);
    const path = join(this.#dir, "ids.json");
    try {
      if (readFileSync(path, "utf8") === body) return;
    } catch {
      // first write
    }
    this.#write(path, body);
  }

  #entity(): { id: string; created_at: number } {
    return { id: randomUUID(), created_at: Math.floor(this.#now() / 1000) };
  }

  // ── nodes and order ─────────────────────────────────────────────────

  resolveNode(it: Item): NodeRef {
    const d = it.data;
    if (d.epic_key) return { key: d.epic_key, by: "jira" };
    const g = d.repo ? this.repoNode(d.repo) : undefined;
    if (g) return { key: g, by: "repo" };
    if (it.group) return { key: it.group, by: "label" };
    return { key: ETC_KEY, by: "etc" };
  }

  /** Fills data.node from the resolver; a placement the user made (by "user") is never overwritten. */
  applyNode(it: Item): boolean {
    const cur = it.data.node;
    if (cur?.by === "user") return false;
    const next = this.resolveNode(it);
    if (cur && cur.key === next.key && cur.by === next.by) return false;
    it.data.node = next;
    return true;
  }

  itemNode(it: Item): NodeRef {
    return it.data.node?.key ? it.data.node : this.resolveNode(it);
  }

  nodeKey(it: Item): string {
    return this.itemNode(it).key;
  }

  renderKey(it: Item): string {
    if (it.deferred) return DEFER_KEY;
    if (it.type === "meeting") return MEETING_KEY;
    return this.nodeKey(it);
  }

  nodeDisplay(key: string): string {
    if (key === DEFER_KEY) return "보류";
    if (key === MEETING_KEY) return "미팅";
    if (key === ETC_KEY) return "기타";
    const name = this.epicNames().get(key);
    return name ? `${key}: ${name}` : key;
  }

  #findOrCreateSubgroup(subgroups: Subgroup[], node: NodeRef | { key: string; by?: string }, label: string, date: string): Subgroup {
    const hit = subgroups.find((s) => s.label === label && s.node?.key === node.key);
    if (hit) return hit;
    const sg: Subgroup = { type: "subgroup", ...this.#entity(), date, label, node: { key: node.key, ...(node.by ? { by: node.by } : {}) } };
    subgroups.push(sg);
    return sg;
  }

  /** Done (merge it) wins over a bug (fix it): development finished is the card's dominant state. Manual groups stay. */
  autoSubgroup(it: Item, subgroups: Subgroup[]): string | undefined {
    if (it.data.subgroup_manual) return undefined;
    const label = it.data.status === "Done" ? "머지하기" : it.data.issuetype === "Bug" ? "버그 고치기" : undefined;
    if (label === undefined) return undefined;
    const id = this.#findOrCreateSubgroup(subgroups, this.itemNode(it), label, it.date).id;
    if (it.data.subgroup_id === id) return undefined;
    it.data.subgroup_id = id;
    return label;
  }

  static #rank(key: string): number {
    return key === DEFER_KEY ? -1 : key === MEETING_KEY ? 0 : key === ETC_KEY ? 9 : 5;
  }

  static #tiebreak(it: Item): string {
    return it.type === "meeting" ? (it.data.time ?? "99:99") : it.title;
  }

  #sort(items: Item[], doneLast: boolean): Item[] {
    const cmp = (a: unknown[], b: unknown[]): number => {
      for (let i = 0; i < a.length; i++) {
        const x = a[i] as string | number;
        const y = b[i] as string | number;
        if (x < y) return -1;
        if (x > y) return 1;
      }
      return 0;
    };
    const key = (it: Item): unknown[] => {
      const k = this.renderKey(it);
      const o = typeof it.data.order === "number" ? it.data.order : Number.POSITIVE_INFINITY;
      const d = doneLast && it.done ? 1 : 0;
      // the submitted copy lists meetings by time, whatever their board order
      if (doneLast && k === MEETING_KEY) return [ScrumStore.#rank(k), k, d, ScrumStore.#tiebreak(it), o];
      return [ScrumStore.#rank(k), k, d, o, ScrumStore.#tiebreak(it)];
    };
    return [...items].sort((a, b) => cmp(key(a), key(b)));
  }

  /** Gives every item without data.order the next order of its node, in natural order; true when any was set. */
  ensureOrders(items: Item[]): boolean {
    const byNode = new Map<string, Item[]>();
    for (const it of items) byNode.set(this.renderKey(it), [...(byNode.get(this.renderKey(it)) ?? []), it]);
    let changed = false;
    for (const its of byNode.values()) {
      const have = its.flatMap((it) => (typeof it.data.order === "number" ? [it.data.order] : []));
      let next = have.length ? Math.max(...have) + 1 : 0;
      const missing = its.filter((it) => typeof it.data.order !== "number").sort((a, b) => (ScrumStore.#tiebreak(a) < ScrumStore.#tiebreak(b) ? -1 : ScrumStore.#tiebreak(a) > ScrumStore.#tiebreak(b) ? 1 : 0));
      for (const it of missing) {
        it.data.order = next++;
        changed = true;
      }
    }
    return changed;
  }

  // ── adding ──────────────────────────────────────────────────────────

  #bareKey(title: string): boolean {
    const prefix = this.config("key_prefix");
    return prefix !== undefined && new RegExp(`^\\s*${prefix.replace(/[^A-Za-z0-9]/g, "")}-\\d+\\s*:?\\s*$`).test(title);
  }

  /** One add (title check, identity dedup, skip/defer tables, my-meeting rule); one result line. The caller saves. */
  addOne(spec: AddSpec, items: Item[], date: string): string {
    const title = spec.title?.trim() ?? "";
    const source = spec.source || "manual";
    const d: ItemData = spec.data && typeof spec.data === "object" ? spec.data : {};
    if (title === "" || this.#bareKey(title)) return "error: 제목이 비었거나 이슈 키뿐이야 — 오늘 끝낼 결과로 써 줘";
    const { jira_key: jk, repo, pr_number: num } = d;
    const isCal = source === "calendar" || source === "meeting";
    for (const ex of items) {
      const ed = ex.data;
      if (repo && num !== undefined && ed.repo === repo && ed.pr_number === num) return `[skip] 중복(PR ${repoBase(repo)}#${num}): ${title}`;
      if (jk && ed.jira_key === jk) return `[skip] 중복(${jk}): ${title}`;
      const bothPr = repo && num !== undefined && ed.repo && ed.pr_number !== undefined;
      if (ex.title === title && !bothPr) return `[skip] 중복: ${title} (${source})`;
    }
    if (jk && this.#set("jiraSkip", "Key").has(jk)) return `[skip-list] ${title}`;
    if (this.prSkipped(repo, num)) return `[skip-list] ${title}`;
    if (isCal) {
      const allDay = "all_day" in d ? Boolean(d.all_day) : d.time === undefined || d.time === null;
      if (!this.calendarInclude(title, d.attendees, allDay, d.calendar)) return `[exclude] 내 미팅 아님: ${title}`;
      if ([...this.#set("calendarSkip", "Keyword")].some((kw) => title.includes(kw))) return `[skip-list] ${title}`;
    }
    const deferred = this.#autoDeferred(d);
    const group = spec.group || (typeof d.group === "string" ? d.group : undefined) || (repo ? this.repoNode(repo) : undefined) || null;
    const it: Item = { ...this.#entity(), type: spec.type || "sole-work", date, title, group, big3: false, deferred, source, data: d };
    this.applyNode(it);
    this.autoSubgroup(it, this.subgroups(date));
    items.push(it);
    return `[추가] ${title} (${source})${deferred ? " [오늘 보류]" : ""}`;
  }

  addBatch(specs: AddSpec[], date = this.today()): string[] {
    const items = this.load(date);
    const out = specs.map((s) => this.addOne(s, items, date));
    if (out.some((l) => l.startsWith("[추가]"))) this.save(date, items);
    return out;
  }

  /** Copies the latest earlier board's open work (not meetings, not done) to today, keeping identity and first-seen date. */
  carryover(): string {
    const today = this.today();
    const prev = this.dates().filter((d) => d < today).pop();
    if (prev === undefined) return "이월할 이전 스크럼 없음";
    const prevItems = this.load(prev);
    if (prevItems.length === 0) return `직전 스크럼(${prev}) 비어 있음`;
    const prevSubgroups = new Map(this.subgroups(prev).map((s) => [s.id, s]));
    const todayItems = this.load(today);
    const todaySubgroups = this.subgroups(today);
    let added = 0;
    for (const it of prevItems) {
      if (it.type === "meeting" || it.done) continue;
      const data: ItemData = { ...it.data };
      if (data.origin_date === undefined) data.origin_date = prev;
      const next: Item = { id: it.id, created_at: it.created_at, type: it.type || "sole-work", date: today, title: it.title, group: it.group ?? null, big3: false, deferred: this.#autoDeferred(data), source: "carryover", ...(it.source ? { origin_source: it.source === "carryover" ? (it.origin_source ?? it.source) : it.source } : {}), data };
      this.applyNode(next);
      const sg = data.subgroup_id ? prevSubgroups.get(data.subgroup_id) : undefined;
      if (sg && sg.node?.key !== this.nodeKey(next)) delete data.subgroup_id;
      if (todayItems.some((ex) => ex.id === next.id || (ex.title === next.title && ex.source === "carryover"))) continue;
      const sid = data.subgroup_id;
      if (sid && prevSubgroups.has(sid) && !todaySubgroups.some((s) => s.id === sid)) todaySubgroups.push({ ...prevSubgroups.get(sid)!, date: today, big3: false });
      todayItems.push(next);
      added++;
    }
    this.save(today, todayItems);
    return `[carryover] ${prev} → ${today}: ${added}개 복사됨`;
  }

  // ── edits (tokens are display letters, child ids like m.1, or entity ids) ──

  #entityOf(tok: string): string | undefined {
    return this.ids().letters[tok] ?? tok;
  }

  /** Items a token names: one item, or every member of a sub-group header. */
  resolve(tokens: string[], items: Item[]): Item[] {
    const byId = new Map(items.map((it) => [it.id, it]));
    const out: Item[] = [];
    const seen = new Set<string>();
    const push = (it: Item) => {
      if (!seen.has(it.id)) {
        seen.add(it.id);
        out.push(it);
      }
    };
    for (const tok of tokens) {
      const eid = this.#entityOf(tok);
      if (eid === undefined) continue;
      const it = byId.get(eid);
      if (it) push(it);
      else for (const m of items.filter((x) => x.data.subgroup_id === eid)) push(m);
    }
    return out;
  }

  #edit(fn: (items: Item[], date: string) => string): string {
    const date = this.today();
    const items = this.load(date);
    const msg = fn(items, date);
    if (!msg.startsWith("error:")) this.save(date, items);
    return msg;
  }

  remove(tokens: string[]): string {
    const date = this.today();
    const items = this.load(date);
    const drop = new Set(this.resolve(tokens, items).map((it) => it.id));
    const kept = items.filter((it) => !drop.has(it.id));
    this.save(date, kept);
    return `[제거] ${items.length - kept.length}개 삭제됨`;
  }

  /** Replaces the focus set. A sub-group header token focuses the group itself (the submitted copy folds it to one line). */
  big3(tokens: string[]): string {
    return this.#edit((items, date) => {
      const target = new Set(this.resolve(tokens, items).map((it) => it.id));
      const headers = new Set(tokens.map((t) => this.#entityOf(t)));
      for (const sg of this.subgroups(date)) sg.big3 = headers.has(sg.id);
      for (const it of items) {
        if (it.type === "meeting") continue;
        if (it.done) {
          it.big3 = true; // done turned it on; re-picking focus must not drop today's outcome
          continue;
        }
        it.big3 = target.has(it.id);
        if (it.big3) it.deferred = false;
      }
      return `[big3] ${tokens.length ? tokens.join(", ") : "전체 해제"}${tokens.length > 3 ? " (⚠ MIT 권장 3)" : ""}`;
    });
  }

  defer(tokens: string[]): string {
    return this.#edit((items) => {
      const target = this.resolve(tokens, items);
      for (const it of target) {
        it.deferred = !it.deferred;
        if (it.deferred) {
          it.big3 = false;
          it.done = false;
          delete it.data.subgroup_id; // deferring moves it to [보류]; a header must not split across two nodes
        }
      }
      return `[defer] ${target.length}개 토글됨`;
    });
  }

  /** Finished today: struck through, a focus by construction, not carried tomorrow. Only the user marks it. */
  done(tokens: string[]): string {
    return this.#edit((items) => {
      const target = this.resolve(tokens, items);
      for (const it of target) {
        it.done = !it.done;
        it.big3 = it.done;
        if (it.done) it.deferred = false;
      }
      return `[done] ${target.length}개 토글됨`;
    });
  }

  move(token: string, node: string | null): string {
    return this.#edit((items, date) => {
      const sgs = new Map(this.subgroups(date).map((s) => [s.id, s]));
      const header = sgs.get(this.#entityOf(token) ?? "");
      const targets = this.resolve([token], items);
      if (targets.length === 0) return `error: '${token}' 없음`;
      if (header && node !== null) header.node = { key: node, by: "user" };
      for (const it of targets) {
        if (node === null) {
          delete it.data.node;
          this.applyNode(it);
        } else it.data.node = { key: node, by: "user" };
        const sg = it.data.subgroup_id ? sgs.get(it.data.subgroup_id) : undefined;
        if (sg && sg.node?.key !== this.nodeKey(it)) delete it.data.subgroup_id;
      }
      return `[move] ${targets.length}개 ${node === null ? "사람 배치 해제" : `→ [${node}]`}`;
    });
  }

  shift(token: string, dir: "up" | "down"): string {
    return this.#edit((items) => {
      this.ensureOrders(items);
      const t = this.resolve([token], items);
      if (t.length !== 1) return "error: 항목 하나를 골라 줘(하위그룹 헤더 불가)";
      const target = t[0]!;
      const k = this.renderKey(target);
      const sibs = items.filter((it) => this.renderKey(it) === k).sort((a, b) => (a.data.order ?? 0) - (b.data.order ?? 0));
      const j = sibs.indexOf(target) + (dir === "up" ? -1 : 1);
      const other = sibs[j];
      if (other === undefined) return `[shift] ${target.title} 이미 끝`;
      [target.data.order, other.data.order] = [other.data.order, target.data.order];
      return `[shift] ${target.title} ${dir}`;
    });
  }

  /** A status tag after the title, outside the strikethrough; empty text clears it. */
  note(token: string, text: string): string {
    return this.#edit((items) => {
      const it = items.find((x) => x.id === this.#entityOf(token));
      if (it === undefined) return `error: '${token}' 항목 없음`;
      if (text.trim()) it.data.note = text.trim();
      else delete it.data.note;
      return `[note] ${it.title} — ${text.trim() || "(지움)"}`;
    });
  }

  rename(token: string, title: string): string {
    const next = title.trim();
    if (next === "" || this.#bareKey(next)) return "error: 제목이 비었거나 이슈 키뿐이야";
    return this.#edit((items, date) => {
      const eid = this.#entityOf(token);
      const sg = this.subgroups(date).find((s) => s.id === eid);
      if (sg) {
        const old = sg.label;
        sg.label = next;
        return `[rename] ${old} → ${next}`;
      }
      const it = items.find((x) => x.id === eid);
      if (it === undefined) return `error: '${token}' 항목 없음`;
      if (items.some((x) => x.title === next && x.id !== eid)) return `error: 같은 제목이 이미 있어: ${next}`;
      const old = it.title;
      it.title = next;
      return `[rename] ${old} → ${next}`;
    });
  }

  /** Groups items into a (node, label) sub-group inside their node; label null clears (and stops auto-grouping them). */
  subgroup(tokens: string[], label: string | null): string {
    return this.#edit((items, date) => {
      const targets = this.resolve(tokens, items);
      if (targets.length === 0) return "error: 고른 항목이 없어";
      for (const it of targets) {
        if (label === null) delete it.data.subgroup_id;
        else it.data.subgroup_id = this.#findOrCreateSubgroup(this.subgroups(date), this.itemNode(it), label, date).id;
        it.data.subgroup_manual = true;
      }
      return `[subgroup] ${targets.length}개 ${label === null ? "해제" : `→ ${label}`}`;
    });
  }

  /** A board-level work state ("self-QA 대기"), apart from the tracker status, shown in both renders; null clears. */
  state(token: string, label: string | null): string {
    return this.#edit((items) => {
      const targets = this.resolve([token], items);
      if (targets.length === 0) return `error: '${token}' 없음`;
      for (const it of targets) {
        if (label === null || label.trim() === "") delete it.data.work_state;
        else it.data.work_state = label.trim();
      }
      return `[state] ${targets.length}개 ${label?.trim() ? `→ ${label.trim()}` : "해제"}`;
    });
  }

  /** The panel's write path: one command by name, the board's keys mapped onto the methods above. */
  command(cmd: string, args: string[]): string {
    const [a = "", ...rest] = args;
    switch (cmd) {
      case "big3": return this.big3(args);
      case "defer": return this.defer(args);
      case "done": return this.done(args);
      case "remove": return this.remove(args);
      case "subgroup": {
        const label = args[args.length - 1] ?? "";
        return this.subgroup(args.slice(0, -1), label === "--clear" ? null : label);
      }
      case "shift": return a && (rest[0] === "up" || rest[0] === "down") ? this.shift(a, rest[0]) : "error: shift <id> up|down";
      case "rename": return this.rename(a, rest.join(" "));
      case "state": return this.state(a, rest.join(" ") || null);
      case "note": return this.note(a, rest.join(" "));
      case "move": return this.move(a, rest[0] === "--clear" || rest.length === 0 ? null : rest.join(" "));
      case "add": return this.addBatch([{ title: args.join(" ") }])[0] ?? "error: 빈 입력";
      case "link": return this.link(a, rest[0] === "--clear" || rest.length === 0 ? null : (rest[0] ?? null));
      default: return `error: 모르는 명령 ${cmd}`;
    }
  }

  /** Changes whenever today's board or the names it shows change: the panel's push signal (no polling by the page). */
  stamp(): string {
    const sig = (p: string) => {
      try {
        const st = statSync(p);
        return `${st.mtimeMs}:${st.size}`;
      } catch {
        return "-";
      }
    };
    return [this.today(), sig(this.#dir), sig(this.#path(this.today())), sig(join(this.#dir, "ids.json")), sig(join(this.#memoryDir, TABLES.epicNames))].join("|");
  }

  /** The two side panes: the latest earlier board as submitted, and today's submitted copy as it stands. */
  panes(): { today: { date: string; text: string }; last: { date: string; text: string } } {
    const today = this.today();
    const last = this.dates().filter((d) => d < today).pop();
    return { today: { date: today, text: this.build(today, true).text }, last: { date: last ?? "", text: last ? this.build(last, true).text : "직전 스크럼 없음" } };
  }

  /** Attaches (or with null clears) an issue key, e.g. one read from a PR's branch name after checking its summary. */
  link(token: string, key: string | null): string {
    if (key !== null && !this.keyPattern().test(key)) return `error: 이슈 키 모양이 아니야: ${key}`;
    return this.#edit((items) => {
      const it = items.find((x) => x.id === this.#entityOf(token));
      if (it === undefined) return `error: '${token}' 항목 없음`;
      if (key === null) delete it.data.jira_key;
      else it.data.jira_key = key;
      return `[link] ${it.title} ${key ?? "(해제)"}`;
    });
  }

  // ── render ──────────────────────────────────────────────────────────

  #renderPlan(groups: Map<string, { name: string; items: Item[] }>, subgroups: Subgroup[], prev: Ids, today: string) {
    const prevLetters = prev.date === today ? prev.letters : {};
    const topOf = new Map<string, string>();
    const childOf = new Map<string, string>();
    for (const [lt, eid] of Object.entries(prevLetters)) (lt.includes(".") ? childOf : topOf).set(eid, lt);
    const letters: Record<string, string> = Object.fromEntries(Object.entries(prevLetters).filter(([lt]) => !lt.includes(".")));
    const used = new Set(topOf.values());
    const mint = (): string => {
      for (let i = 0; ; i++) {
        const c = idxToLetters(i);
        if (!used.has(c)) {
          used.add(c);
          return c;
        }
      }
    };
    const sgById = new Map(subgroups.map((s) => [s.id, s]));
    const subOf = (it: Item, key: string): string | undefined => {
      const sid = it.data.subgroup_id;
      return sid && sgById.get(sid)?.node?.key === key ? sid : undefined;
    };
    type Line = { kind: "item"; id: string; item: Item } | { kind: "subgroup"; id: string; sid: string; label: string; children: { id: string; item: Item }[] };
    const plan: { key: string; name: string; items: Item[]; lines: Line[] }[] = [];
    for (const [key, node] of groups) {
      const order: string[] = [];
      const members = new Map<string, Item[]>();
      for (const it of node.items) {
        const sid = subOf(it, key);
        if (sid === undefined) continue;
        if (!members.has(sid)) {
          members.set(sid, []);
          order.push(sid);
        }
        members.get(sid)!.push(it);
      }
      const lines: Line[] = [];
      for (const it of node.items) {
        if (subOf(it, key) !== undefined) continue;
        const lt = topOf.get(it.id) ?? mint();
        letters[lt] = it.id;
        lines.push({ kind: "item", id: lt, item: it });
      }
      for (const sid of order) {
        const lt = topOf.get(sid) ?? mint();
        letters[lt] = sid;
        const kids = members.get(sid)!;
        const taken = new Set<number>();
        for (const it of kids) {
          const c = childOf.get(it.id);
          if (c?.startsWith(`${lt}.`)) taken.add(Number(c.split(".")[1]));
        }
        const nextN = (): number => {
          let n = 1;
          while (taken.has(n)) n++;
          taken.add(n);
          return n;
        };
        const children = kids.map((it) => {
          let c = childOf.get(it.id);
          if (!c?.startsWith(`${lt}.`)) c = `${lt}.${nextN()}`;
          letters[c] = it.id;
          return { id: c, item: it };
        });
        lines.push({ kind: "subgroup", id: lt, sid, label: sgById.get(sid)!.label, children });
      }
      plan.push({ key, name: node.name, items: node.items, lines });
    }
    return { plan, letters };
  }

  static #stats(items: Item[]): string {
    const prs = items.filter((i) => i.data.repo && i.data.pr_number);
    const parts: string[] = [];
    if (prs.length) parts.push(`PR ${prs.filter((i) => !i.data.draft).length}/${prs.length} ready`);
    const n = (f: (i: Item) => boolean) => items.filter(f).length;
    if (n((i) => i.big3)) parts.push(`big3 ${n((i) => i.big3)}`);
    if (n((i) => Boolean(i.done))) parts.push(`완료 ${n((i) => Boolean(i.done))}`);
    if (n((i) => i.deferred)) parts.push(`보류 ${n((i) => i.deferred)}`);
    return parts.length ? parts.join(" · ") : `${items.length}개`;
  }

  /**
   * One render of a day, as text and as structure (rows match the text lines one to one). clean is the submitted copy:
   * meetings and focus only, no letters or markers, links rendered, done items last and still struck through.
   * Rendering the board (not clean) also fixes today's letters and orders, and auto-focuses when there are 3 or fewer.
   */
  build(date = this.today(), clean = false): Board {
    const items = this.load(date);
    if (items.length === 0) return { date, empty: true, text: `스크럼 없음: ${date}`, nodes: [] };
    const work = items.filter((it) => it.type !== "meeting" && !it.deferred);
    let dirty = false;
    if (!clean && work.length <= 3 && !work.some((it) => it.big3)) {
      for (const it of work) it.big3 = true;
      dirty = true;
    }
    if (!clean && this.ensureOrders(items)) dirty = true;
    if (dirty) this.save(date, items);
    const hidden = (it: Item) => it.deferred || (it.type !== "meeting" && !it.big3);
    const visible = this.#sort(items, clean).filter((it) => !(clean && hidden(it)));
    const groups = new Map<string, { name: string; items: Item[] }>();
    for (const it of visible) {
      const k = this.renderKey(it);
      if (!groups.has(k)) groups.set(k, { name: this.nodeDisplay(k), items: [] });
      groups.get(k)!.items.push(it);
    }
    const subgroups = this.subgroups(date);
    const sgById = new Map(subgroups.map((s) => [s.id, s]));
    const { plan, letters } = this.#renderPlan(groups, subgroups, this.ids(), date);
    if (!clean) this.#saveIds({ date, letters });

    const prUrl = (repo: string, num: unknown) => `https://github.com/${repo}/pull/${String(num)}`;
    const leaf = (it: Item): string => {
      const { jira_key: jk, repo, pr_number: num } = it.data;
      let body: string;
      if (jk) {
        body = clean ? `[${jk}](${this.issueUrl(jk)}): ${it.title}` : `${jk}: ${it.title}`;
        if (clean && repo && num) body += ` [(link)](${prUrl(repo, num)})`;
      } else if (repo && num) body = clean ? `${it.title} [(link)](${prUrl(repo, num)})` : it.title;
      else body = it.title;
      if (it.data.work_state) body += ` · ${it.data.work_state}`;
      if (it.data.related && !clean) body += ` · ↔ ${it.data.related}`;
      return body;
    };
    const bodyText = (it: Item): string => {
      let body = leaf(it);
      if (!clean && it.source === "carryover") body += ` (cont. ${it.data.origin_date ? workdaysBetween(it.data.origin_date, date) : 0}d)`;
      return body;
    };
    const line = (it: Item, indent: string, id: string): string => {
      let body = bodyText(it);
      if (it.done) body = `~~${body}~~`;
      if (it.data.note) body += ` — ${it.data.note}`;
      if (clean) return `${indent}${body}`;
      return `${indent}(${id})${it.big3 ? "++" : it.deferred ? "--" : " "}${body}`;
    };
    const url = (it: Item): string | null => (it.data.jira_key ? this.issueUrl(it.data.jira_key) : it.data.repo && it.data.pr_number ? prUrl(it.data.repo, it.data.pr_number) : null);
    const row = (it: Item, id: string, depth: number): Row => {
      const d = it.data;
      const meta = Object.fromEntries(([["jira", d.jira_key], ["status", d.status], ["draft", d.draft], ["repo", d.repo], ["pr", d.pr_number], ["note", d.note]] as [string, unknown][]).filter(([, v]) => v));
      return { kind: "item", id, entity: it.id, depth, text: bodyText(it), big3: it.big3, deferred: it.deferred, done: Boolean(it.done), url: url(it), meta };
    };

    const out = [`# ${date} 스크럼`, ""];
    const nodes: BoardNode[] = [];
    const epicKey = this.keyPattern();
    for (const node of plan) {
      const rows: Row[] = [];
      const header = clean && new RegExp(`^${epicKey.source}$`).test(node.key) ? `[${node.key}](${this.issueUrl(node.key)}): ${this.epicNames().get(node.key) ?? ""}`.replace(/: $/, "") : node.name;
      const stats = clean ? "" : node.key === MEETING_KEY || node.key === DEFER_KEY ? `${node.items.length}건` : ScrumStore.#stats(node.items);
      out.push(clean ? `[${header}]` : `[${header}] ${stats}`.trimEnd());
      for (const ln of node.lines) {
        if (ln.kind === "item") {
          out.push(line(ln.item, "- ", ln.id));
          rows.push(row(ln.item, ln.id, 0));
          continue;
        }
        const sgBig3 = Boolean(sgById.get(ln.sid)?.big3);
        if (clean && !sgBig3) {
          for (const ch of ln.children) out.push(line(ch.item, "- ", ch.id));
          continue;
        }
        const sgDone = ln.children.length > 0 && ln.children.every((c) => c.item.done);
        const sgText = sgDone ? `~~${ln.label}~~` : ln.label;
        if (clean) {
          out.push(`- ${sgText}`);
          continue;
        }
        out.push(`- (${ln.id}) ${sgText}`);
        rows.push({ kind: "subgroup", id: ln.id, entity: ln.sid, depth: 0, text: ln.label, count: ln.children.length, big3: sgBig3, deferred: false, done: sgDone, url: null });
        for (const ch of ln.children) {
          out.push(line(ch.item, "  - ", ch.id));
          const r = row(ch.item, ch.id, 1);
          if (sgBig3) r.big3 = false;
          rows.push(r);
        }
      }
      out.push("");
      nodes.push({ key: node.key, name: node.name, header, stats, rows });
    }
    return { date, empty: false, text: out.join("\n").trimEnd(), nodes };
  }
}
