import { JiraError } from "./auth.ts";
import type { Json, JiraMcp } from "./mcp.ts";

// Enough to answer "what is this card, who owns it, where does it sit" without the description; the MCP default field set is far wider and mostly noise.
export const CARD_FIELDS = ["summary", "status", "assignee", "reporter", "parent", "issuetype", "priority", "labels", "updated"];
// A search row stays narrow enough to read.
export const SEARCH_FIELDS = ["status", "assignee", "parent", "summary"];

/** Flattens one Jira field value to a single display string. */
export function fieldValue(value: unknown): string {
  if (value === null || value === undefined || (Array.isArray(value) && value.length === 0)) return "-";
  if (typeof value === "object" && !Array.isArray(value)) {
    const record = value as Json;
    for (const key of ["displayName", "name", "key", "value"]) if (record[key]) return String(record[key]);
    return JSON.stringify(value).slice(0, 60);
  }
  if (Array.isArray(value)) return value.map(fieldValue).join(",");
  const text = String(value);
  // ISO with milliseconds and offset: minutes is what a human reads off a listing.
  return text.length > 16 && text[4] === "-" && text[10] === "T" ? text.slice(0, 16).replace("T", " ") : text;
}

/** One header line per comment: who wrote it, when, and the id an API call needs. */
export function commentHead(c: Json): string {
  const author = ((c["author"] as Json | undefined)?.["displayName"] as string | undefined) || "-";
  const edited = c["updated"] && c["updated"] !== c["created"] ? "  (edited)" : "";
  return `${author}  ${fieldValue(c["created"])}${edited}  id=${String(c["id"] ?? "-")}`;
}

/** The read side of the Jira port: every method returns plain text an agent can read. */
export class JiraReads {
  readonly #mcp: JiraMcp;
  constructor(mcp: JiraMcp) {
    this.#mcp = mcp;
  }

  /** The raw search result, for the event source. */
  async searchRaw(jql: string, fields: string[], max: number): Promise<Json> {
    const res = await this.#mcp.call("searchJiraIssuesUsingJql", { jql, fields, maxResults: max });
    return Array.isArray(res) ? { issues: res } : (res as Json);
  }

  async search(jql: string, options: { max?: number; fields?: string[] } = {}): Promise<string> {
    const max = options.max ?? 50;
    if (!Number.isInteger(max) || max < 1 || max > 100) throw new JiraError("max must be an integer from 1 to 100");
    const fields = options.fields ?? SEARCH_FIELDS;
    const res = await this.searchRaw(jql, fields, max);
    const issues = (res["issues"] as Json[] | undefined) ?? [];
    if (issues.length === 0) return `no cards match: ${jql}`;
    const cols = ["key", ...fields.filter((f) => f !== "summary"), "summary"];
    const rows = issues.map((i) => [String(i["key"] ?? "-"), ...cols.slice(1).map((c) => fieldValue(((i["fields"] as Json | undefined) ?? {})[c]))]);
    const widths = cols.map((c, n) => Math.max(c.length, ...rows.map((r) => (r[n] as string).length)));
    // The last column absorbs the rest of the line, so it is never padded.
    const line = (cells: string[]) => cells.map((c, n) => (n < cells.length - 1 ? c.padEnd(widths[n] as number) : c)).join("  ");
    const out = [line(cols.map((c) => c.toUpperCase())), ...rows.map(line), "", `${rows.length} cards`];
    if (res["nextPageToken"]) out.push("more exist: narrow the JQL or raise max");
    return out.join("\n");
  }

  async info(key: string): Promise<string> {
    const issue = (await this.#mcp.call("getJiraIssue", { issueIdOrKey: key, fields: CARD_FIELDS, fieldsByKeys: true, view: "full" })) as Json;
    const fields = (issue["fields"] as Json | undefined) ?? {};
    return [`${"key".padEnd(10)} ${String(issue["key"] ?? key)}`, ...CARD_FIELDS.map((name) => `${name.padEnd(10)} ${fieldValue(fields[name])}`)].join("\n");
  }

  /** The description: rendered is the server's markdown for reading; html is the raw HTML jira_edit_* works on, with a ptr attribute on each element (the shown copy only), and a pointer narrows it to one element. */
  async show(key: string, pointer?: string, view: "rendered" | "html" = "rendered"): Promise<string> {
    if (view === "rendered") {
      if (pointer) throw new JiraError("a pointer narrows the html view only: pass view html");
      return (await this.#mcp.getDescription(key, "markdown")) || `${key} has no description.`;
    }
    const { annotated } = await import("./html-edit.ts");
    return annotated(await this.#mcp.getDescription(key, "html"), pointer);
  }

  /** Posts one new comment right away: a comment has no existing body to pre-flight against. */
  async commentAdd(key: string, text: string): Promise<string> {
    if (text.trim() === "") throw new JiraError("comment text is empty");
    const res = await this.#mcp.addComment(key, text);
    return typeof res === "object" && res !== null && (res as Json)["id"] ? `posted: ${commentHead(res as Json)}` : typeof res === "string" ? res : JSON.stringify(res);
  }

  async comments(key: string): Promise<string> {
    const items = await this.#mcp.listComments(key);
    if (items.length === 0) return `${key} has no comments.`;
    const out = items.map((c, n) => `${"─".repeat(72)}\n#${n}  ${commentHead(c)}\n${String(c["body"] ?? "(no body)")}`);
    return `${out.join("\n")}\n\n${items.length} comments`;
  }
}
