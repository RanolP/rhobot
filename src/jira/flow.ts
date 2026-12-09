import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { JiraError } from "./auth.ts";
import type { Json, JiraMcp } from "./mcp.ts";

// A card's transitions answer for that card's CURRENT status only, so no single card reveals a chain longer than one hop.
// The graph is sampled instead: for each status not yet known, JQL finds one card of the same project and issue type
// sitting in it, and that card's transitions become the edges leaving that status. Cached per `project:issuetype`.

type Edge = { to: string; id: string; name: string; conditional: boolean; screen: boolean };
/** A null row is a status no card was found in: unexplored, not a dead end. */
export type Edges = { [status: string]: Edge[] | null };
type Cache = { [slot: string]: { edges: Edges } };
type Exit = { id: string; name: string; conditional: boolean; screen: boolean };

export class JiraFlow {
  readonly #mcp: JiraMcp;
  readonly #file: string;

  constructor(options: { mcp: JiraMcp; cacheFile: string }) {
    this.#mcp = options.mcp;
    this.#file = options.cacheFile;
  }

  #read(): Cache {
    try {
      return JSON.parse(readFileSync(this.#file, "utf8")) as Cache;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
  }

  #write(cache: Cache): void {
    mkdirSync(dirname(this.#file), { recursive: true });
    writeFileSync(`${this.#file}.tmp`, JSON.stringify(cache, null, 2));
    renameSync(`${this.#file}.tmp`, this.#file);
  }

  /** Project key, issue type name and current status name of one card. v2 filters explicit fields through the view, and only "full" keeps project and issuetype. */
  async place(key: string): Promise<{ project: string; itype: string; status: string }> {
    const issue = (await this.#mcp.call("getJiraIssue", { issueIdOrKey: key, fields: ["status", "project", "issuetype"], fieldsByKeys: true, view: "full" })) as Json;
    const fields = (issue["fields"] as Json | undefined) ?? {};
    const absent = ["project", "issuetype", "status"].filter((n) => typeof fields[n] !== "object" || fields[n] === null);
    if (absent.length > 0) throw new JiraError(`${key} returned no ${absent.join(", ")}: the card cannot be placed in a workflow`);
    const name = (n: string, k: string) => String((fields[n] as Json)[k]);
    return { project: name("project", "key"), itype: name("issuetype", "name"), status: name("status", "name") };
  }

  /** Transitions leaving one card's current status, keyed by destination status. */
  async exits(key: string): Promise<Map<string, Exit>> {
    const res = (await this.#mcp.call("executeRead", { name: "listJiraIssueTransitions", inputs: { issueIdOrKey: key } })) as Json;
    const out = new Map<string, Exit>();
    for (const t of (res["transitions"] as Json[] | undefined) ?? []) {
      if (t["isAvailable"] === false) continue; // v2 lists transitions the card cannot take right now too
      out.set(String((t["to"] as Json)["name"]), { id: String(t["id"]), name: String(t["name"]), conditional: Boolean(t["isConditional"]), screen: Boolean(t["hasScreen"]) });
    }
    return out;
  }

  async #sample(project: string, itype: string, status: string): Promise<string | undefined> {
    const jql = `project = "${project}" AND issuetype = "${itype}" AND status = "${status}" ORDER BY updated DESC`;
    const res = (await this.#mcp.call("searchJiraIssuesUsingJql", { jql, fields: ["status"], maxResults: 1 })) as Json | Json[];
    const issues = (Array.isArray(res) ? res : (res["issues"] as Json[] | undefined)) ?? [];
    return issues[0] === undefined ? undefined : String(issues[0]["key"]);
  }

  async #graph(key: string, refresh = false): Promise<{ project: string; itype: string; status: string; edges: Edges }> {
    const { project, itype, status } = await this.place(key);
    const slot = `${project}:${itype}`;
    const cache = this.#read();
    const edges: Edges = refresh ? {} : { ...cache[slot]?.edges };
    // The card is authoritative for its own status, so that row is re-read even when cached; every other row is a sample and is kept.
    delete edges[status];
    const frontier = [status];
    const seen = new Set<string>();
    while (frontier.length > 0) {
      const s = frontier.shift() as string;
      if (seen.has(s)) continue;
      seen.add(s);
      if (!(s in edges)) {
        const source = s === status ? key : await this.#sample(project, itype, s);
        edges[s] = source === undefined ? null : [...(await this.exits(source))].map(([to, tr]) => ({ to, ...tr }));
      }
      frontier.push(...(edges[s] ?? []).map((e) => e.to));
    }
    cache[slot] = { edges };
    this.#write(cache);
    return { project, itype, status, edges };
  }

  /** Every status the card can reach, one line each, with the transition ids of the route. */
  async flow(key: string, refresh = false): Promise<string> {
    const { project, itype, status, edges } = await this.#graph(key, refresh);
    const routes = routesFrom(edges, status);
    const known = new Set([...Object.keys(edges), ...Object.values(edges).flatMap((outs) => (outs ?? []).map((e) => e.to))]);
    // A workflow's self-loop is a real transition, and listing it says nothing: the card is already there.
    const elsewhere = [...new Set([...known, ...routes.keys()])].filter((s) => s !== status);
    elsewhere.sort((a, b) => (routes.get(a)?.length || 99) - (routes.get(b)?.length || 99) || (a < b ? -1 : 1));
    return [`${key}  ${project}:${itype}`, "", `Current: ${status}`, "You can:", ...elsewhere.map((s) => `    ${arrow(routes.get(s))} ${s}`), "and you may have future transitions."].join("\n");
  }

  /**
   * Walks the chain to target for real, one transition per hop. The sampled graph says where to go; the card's own
   * transitions, re-read before each hop, say whether THIS card may go there. A refused hop stops the walk and says how far
   * it got: earlier hops stay applied, since Jira has no transaction over a status change.
   */
  async move(key: string, target: string): Promise<string> {
    const { status, edges } = await this.#graph(key);
    const wanted = matchStatus(target, Object.keys(edges));
    if (status === wanted) return `${key} is already in ${wanted}: nothing to transition.`;
    const path = chain(edges, status, wanted);
    if (!path) throw new JiraError(`no route from ${status} to ${wanted}: run jira_flow for ${key} to see the graph`);
    const out = [`${status}  ${arrow(routesFrom(edges, status).get(wanted))}  ${wanted}`];
    for (const [n, dst] of path.slice(1).entries()) {
      const live = await this.exits(key);
      const tr = live.get(dst);
      if (!tr) throw new JiraError([...out, `${key} cannot go to ${dst} now (available: ${[...live.keys()].sort().join(", ") || "none"}); only ${n} of ${path.length - 1} hops were applied, run it again for the rest.`].join("\n"));
      await this.#mcp.call("transitionJiraIssue", { issueIdOrKey: key, transitionId: tr.id });
      out.push(`done ${n + 1}/${path.length - 1} ${dst}  [${tr.id} ${tr.name}]`);
    }
    const now = (await this.place(key)).status;
    if (now !== wanted) throw new JiraError([...out, `expected ${wanted} but the card is in ${now}: a workflow post function moved the status`].join("\n"));
    return [...out, "", `${key} is now in ${now}`].join("\n");
  }
}

export function matchStatus(name: string, known: string[]): string {
  const lower = name.toLowerCase();
  const exact = known.find((s) => s.toLowerCase() === lower);
  if (exact) return exact;
  const near = known.filter((s) => s.toLowerCase().includes(lower));
  if (near.length === 1) return near[0] as string;
  if (near.length > 1) throw new JiraError(`"${name}" matches several statuses (${near.sort().join(", ")}): use the exact name`);
  throw new JiraError(`this workflow has no status "${name}"; known: ${[...known].sort().join(", ")}`);
}

/** Shortest status chain from start to target, inclusive, or undefined. */
export function chain(edges: Edges, start: string, target: string): string[] | undefined {
  const prev = new Map<string, string | undefined>([[start, undefined]]);
  const frontier = [start];
  while (frontier.length > 0) {
    const s = frontier.shift() as string;
    if (s === target) {
      const path: string[] = [];
      for (let cur: string | undefined = s; cur !== undefined; cur = prev.get(cur)) path.unshift(cur);
      return path;
    }
    for (const e of edges[s] ?? []) {
      if (prev.has(e.to)) continue;
      prev.set(e.to, s);
      frontier.push(e.to);
    }
  }
  return undefined;
}

/**
 * Cheapest transition-id path from start to every status it can reach. A status sitting only behind an unexplored (null)
 * row is reachable in the real workflow yet has no path here: callers report it with no ids rather than leave it out.
 */
export function routesFrom(edges: Edges, start: string): Map<string, string[]> {
  const routes = new Map<string, string[]>();
  const frontier: [string, string[]][] = [[start, []]];
  while (frontier.length > 0) {
    const [s, path] = frontier.shift() as [string, string[]];
    for (const e of edges[s] ?? []) {
      if (routes.has(e.to)) continue;
      routes.set(e.to, [...path, e.id]);
      frontier.push([e.to, routes.get(e.to) as string[]]);
    }
  }
  return routes;
}

/** `--31-->` for one hop, `==31==111==>` for a chain, `~~???~~>` for no route. */
export function arrow(ids: string[] | undefined): string {
  if (!ids || ids.length === 0) return "~~???~~>";
  return ids.length === 1 ? `--${ids[0]}-->` : "==" + ids.join("==") + "==>";
}
