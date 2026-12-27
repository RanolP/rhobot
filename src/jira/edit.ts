import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { JiraError } from "./auth.ts";
import type { Document } from "domhandler";
import { applyOp, fragment, nodeHtml, parse, roundTrip, select, selectJq, serialize, shown, sortKey, summary } from "./html-edit.ts";
import type { JiraMcp } from "./mcp.ts";
import type { Op } from "./ops.ts";

// Staged edits: queue stages one edit against a card's description, nothing is written until apply, which pre-flights
// every card and then writes one editJiraIssue per card. Jira has no transaction, so a clean zero-write abort is the
// only safe failure.

export type Entry = { key: string; selector: string; mode: "css" | "jq"; op: Op; content: unknown; all: boolean; pointers: string[]; snapshots: unknown[] };
type Drift = { entry: number; key: string; ptr: string; was: unknown; now: unknown; ptrs: string[]; current: unknown[] };

/** Canonical JSON with sorted keys and no whitespace, so the drift token depends on content only. */
export function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  if (typeof v === "object" && v !== null) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v);
}

/** First 8 hex of a SHA-256 over the drifted state: a change arriving afterwards produces a different token, so a stale one stops working. */
export function driftToken(drifts: Pick<Drift, "key" | "ptr" | "now">[]): string {
  const rows = drifts.map((d) => [d.key, d.ptr, d.now] as const).sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));
  return createHash("sha256").update(canon(rows)).digest("hex").slice(0, 8);
}

/** Runs fn holding name exclusively for holder (ResourceBroker.lock); others wait their turn. */
export type Lock = <T>(name: string, holder: string, fn: () => Promise<T>) => Promise<T>;

/**
 * Each thread (holder) has its own staged queue, so one thread's apply or drop never touches another's edits; the file
 * keeps them all as { holder: Entry[] } (a bare array, the old single queue, belongs to holder ""). apply holds every card
 * it writes through lock, in sorted order, so two threads never interleave a read-check-write on the same card.
 */
export class JiraEdit {
  readonly #mcp: JiraMcp;
  readonly #file: string;
  readonly #lock: Lock;

  constructor(options: { mcp: JiraMcp; queueFile: string; lock?: Lock }) {
    this.#mcp = options.mcp;
    this.#file = options.queueFile;
    this.#lock = options.lock ?? ((_name, _holder, fn) => fn());
  }

  #all(): Record<string, Entry[]> {
    try {
      const raw = JSON.parse(readFileSync(this.#file, "utf8")) as Entry[] | Record<string, Entry[]>;
      return Array.isArray(raw) ? (raw.length > 0 ? { "": raw } : {}) : raw;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
  }

  #read(holder: string): Entry[] {
    return this.#all()[holder] ?? [];
  }

  /** Read-modify-write of the whole file, synchronously, so holders writing their own queues never lose each other's. */
  #write(holder: string, queue: Entry[]): void {
    const all = this.#all();
    if (queue.length === 0) delete all[holder];
    else all[holder] = queue;
    mkdirSync(dirname(this.#file), { recursive: true });
    writeFileSync(`${this.#file}.tmp`, JSON.stringify(all, null, 2));
    renameSync(`${this.#file}.tmp`, this.#file);
  }

  async #load(key: string): Promise<Document> {
    return parse(await this.#mcp.getDescription(key, "html"));
  }

  #pointers(doc: Document, selector: string, mode: "css" | "jq", all: boolean): string[] {
    const ptrs = mode === "jq" ? selectJq(doc, selector) : select(doc, selector);
    if (ptrs.length === 0) throw new JiraError(`selector matched nothing: ${selector}`);
    if (ptrs.length > 1 && !all) {
      const listing = ptrs.slice(0, 8).map((p) => `    ${p}  ${summary(nodeHtml(doc, p))}`).join("\n");
      throw new JiraError(`selector matched ${ptrs.length} nodes — pass all to edit them all:\n${listing}`);
    }
    return ptrs;
  }

  /** Stages ONE edit. html is the HTML fragment for replace/before/after/append; text is the string for the text op. */
  async queue(a: { key: string; op: Op; selector?: string; jq?: string; html?: string; text?: string; all?: boolean }, holder = ""): Promise<string> {
    if ((a.selector === undefined) === (a.jq === undefined)) throw new JiraError("give exactly one of selector (CSS) or jq");
    let payload: unknown = null;
    if (a.op === "text") {
      if (a.text === undefined) throw new JiraError("the text op needs text");
      payload = a.text;
    } else if (a.op !== "delete") {
      fragment(a.html, a.op); // refuses an empty or node-less fragment at queue time
      payload = a.html;
    }
    const doc = await this.#load(a.key);
    const mode = a.jq === undefined ? "css" : "jq";
    const selector = (a.jq ?? a.selector) as string;
    const ptrs = this.#pointers(doc, selector, mode, a.all ?? false);
    const entry: Entry = { key: a.key, selector, mode, op: a.op, content: payload, all: a.all ?? false, pointers: ptrs, snapshots: ptrs.map((p) => nodeHtml(doc, p)) };
    const queue = this.#read(holder);
    queue.push(entry);
    this.#write(holder, queue);
    return [`✓ 큐에 담았습니다  #${queue.length}  ${a.key}  ${a.op}`, ...ptrs.map((p, i) => `    ${p}  ${summary(entry.snapshots[i])}`)].join("\n");
  }

  status(holder = ""): string {
    const queue = this.#read(holder);
    if (queue.length === 0) return "큐가 비어 있습니다.";
    const lines = queue.flatMap((e, i) => [`#${i + 1}  ${e.key}  ${e.op}  ${e.selector}`, ...e.pointers.map((p, j) => `      ${p}  ${summary(e.snapshots[j])}`)]);
    return [...lines, "", `${queue.length}건 대기 중 — jira_edit_apply로 반영합니다.`].join("\n");
  }

  drop(n?: number, all?: boolean, holder = ""): string {
    const queue = this.#read(holder);
    if (all) {
      this.#write(holder, []);
      return `${queue.length}건을 버렸습니다.`;
    }
    if (n === undefined || !Number.isInteger(n) || n < 1 || n > queue.length) throw new JiraError(`#${String(n)} 은 큐에 없습니다 (1..${queue.length})`);
    const [gone] = queue.splice(n - 1, 1) as [Entry];
    this.#write(holder, queue);
    return `#${n} ${gone.key} ${gone.op} ${gone.selector} — 버렸습니다.`;
  }

  /** Dry-runs every queued card and writes nothing. Selectors re-resolve against the progressively edited document, so a delete that shifts later siblings is seen by the next entry. */
  async #plan(queue: Entry[]): Promise<{ docs: Map<string, Document>; drifts: Drift[] }> {
    const docs = new Map<string, Document>();
    for (const e of queue) if (!docs.has(e.key)) docs.set(e.key, await this.#load(e.key));
    const drifts: Drift[] = [];
    queue.forEach((e, i) => {
      const doc = docs.get(e.key) as Document;
      const ptrs = this.#pointers(doc, e.selector, e.mode, e.all);
      // HTML strings, not live nodes: a later entry on the same card mutates doc in place and would rewrite this entry's drift evidence.
      const current = ptrs.map((p) => nodeHtml(doc, p));
      // A changed match COUNT is drift too: reporting only the pairwise diffs would let an entry silently apply to nothing while apply still claimed success.
      const recount = ptrs.length !== e.snapshots.length;
      const bad = ptrs.map((p, j) => ({ p, now: current[j], was: e.snapshots[j] })).filter((x) => recount || canon(x.now) !== canon(x.was));
      if (bad.length > 0) {
        drifts.push(...bad.map((x) => ({ entry: i, key: e.key, ptr: x.p, was: x.was, now: x.now, ptrs, current })));
        return;
      }
      for (const p of [...ptrs].sort(sortKey).reverse()) applyOp(doc, p, e.op, e.content);
    });
    return { docs, drifts };
  }

  async apply(token?: string, holder = ""): Promise<string> {
    const queue = this.#read(holder);
    if (queue.length === 0) return "큐가 비어 있습니다.";
    // Every card of the batch, held in sorted order (no two applies can deadlock), from the first read to the last write.
    const keys = [...new Set(queue.map((e) => e.key))].sort();
    const held = keys.reduceRight<() => Promise<string>>((inner, key) => () => this.#lock(`jira-card:${key}`, holder, inner), () => this.#applyHeld(queue, token, holder));
    return held();
  }

  async #applyHeld(queue: Entry[], token: string | undefined, holder: string): Promise<string> {
    let { docs, drifts } = await this.#plan(queue);
    const out: string[] = [];
    if (drifts.length > 0) {
      const t = driftToken(drifts);
      const report = drifts.flatMap((d) => [`✗ ${d.key}  ${d.ptr}  큐에 담을 때와 내용이 다릅니다`, `    큐 스냅샷 : ${d.was === undefined ? "(없음)" : shown(d.was)}`, `    현재 카드 : ${shown(d.now)}`, ""]);
      if (token !== t) {
        const stale = token ? [`  token=${token} 은 현재 상태와 맞지 않습니다 (그 사이 카드가 또 바뀌었습니다).`] : [];
        throw new JiraError([...report, ...stale, "  그래도 밀어붙이려면:", `      jira_edit_apply token=${t}`, "nothing written"].join("\n"));
      }
      out.push(...report, `  token=${t} 확인 — 드리프트를 무시하고 진행합니다.`, "");
      // Accept what the card actually holds now as each drifted entry's new baseline.
      for (const d of drifts) {
        const e = queue[d.entry] as Entry;
        e.pointers = d.ptrs;
        e.snapshots = d.current;
      }
      ({ docs, drifts } = await this.#plan(queue));
      if (drifts.length > 0) throw new JiraError("card changed again between the check and the write — re-run jira_edit_apply");
    }
    for (const [key, doc] of docs) {
      const err = roundTrip(doc);
      if (err) throw new JiraError(`${key} would not round-trip as HTML, nothing written:\n    ${err}`);
    }
    for (const [key, doc] of docs) {
      await this.#mcp.putDescription(key, serialize(doc));
      out.push(`✓ ${key} 반영 완료`);
    }
    this.#write(holder, []);
    out.push("", `${queue.length}건 적용, 큐를 비웠습니다.`);
    return out.join("\n");
  }
}
