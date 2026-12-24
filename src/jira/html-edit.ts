import { spawnSync } from "node:child_process";
import { selectAll } from "css-select";
import { Element, Text, isTag, type AnyNode, type ChildNode, type Document } from "domhandler";
import { append, appendChild, getOuterHTML, prepend, removeElement, textContent } from "domutils";
import { parseDocument } from "htmlparser2";
import { JiraError } from "./auth.ts";

// The selector surface and the edit primitives of a card's description HTML. The tree IS what a CSS selector matches: the
// HTML Jira returns (getJiraIssue, responseContentFormat html, the lossless round-trip format), parsed once. A pointer is
// a JSON-pointer-like path of child indexes over that tree ("/3/1" = second child of the fourth top-level node); the root is "".

type Container = Document | Element;

export const parse = (html: string): Document => parseDocument(html);
// "utf8": only the markup characters become entities; the default would turn every Korean letter into &#x...;.
const OUT = { encodeEntities: "utf8" } as const;
export const serialize = (doc: Document): string => getOuterHTML(doc, OUT);
const htmlOf = (node: AnyNode): string => getOuterHTML(node, OUT);

/** Pointer of a node: the child index at each level from the root down. */
export function pointerOf(node: AnyNode): string {
  const idx: number[] = [];
  for (let cur: AnyNode = node; cur.parent; cur = cur.parent) idx.unshift(cur.parent.children.indexOf(cur as ChildNode));
  return idx.map((i) => `/${i}`).join("");
}

const parts = (ptr: string): number[] => (ptr === "" ? [] : ptr.slice(1).split("/").map(Number));

/** Container, index and node of a pointer; container is undefined at the root. */
export function locate(doc: Document, ptr: string): { container: Container | undefined; index: number; node: AnyNode } {
  let node: AnyNode = doc, container: Container | undefined, index = -1;
  for (const i of parts(ptr)) {
    const kids: ChildNode[] | undefined = "children" in node ? node.children : undefined;
    const next: ChildNode | undefined = kids?.[i];
    if (!next || !Number.isInteger(i)) throw new JiraError(`pointer ${ptr} does not resolve in this document`);
    container = node as Container;
    index = i;
    node = next;
  }
  return { container, index, node };
}

/** The HTML of the node a pointer names, or the whole description; every element carries a ptr attribute so the agent can address it. This copy is for reading: never write it back. */
export function annotated(html: string, ptr?: string): string {
  const doc = parse(html);
  const mark = (nodes: ChildNode[]) => nodes.forEach((n) => { if (isTag(n)) { n.attribs["ptr"] = pointerOf(n); mark(n.children); } });
  mark(doc.children);
  const out = getOuterHTML(ptr ? locate(doc, ptr).node : doc, OUT);
  // Line breaks before block tags make the long one-line HTML scannable; the shown copy only.
  return out.replace(/(<(?:h[1-6]|p|ul|ol|li|table|thead|tbody|tr|pre|blockquote|div|hr)\b)/g, "\n$1").trim();
}

export function select(doc: Document, css: string): string[] {
  try {
    return selectAll(css, doc).map((el) => pointerOf(el));
  } catch (error) {
    throw new JiraError(`bad selector ${JSON.stringify(css)}: ${(error as Error).message}`);
  }
}

/** Escape hatch for what CSS cannot express: a jq expression evaluated against each element as {tag, attrs, text}. */
export function selectJq(doc: Document, expr: string): string[] {
  const lines: string[] = [];
  const walk = (nodes: ChildNode[]) => nodes.forEach((n) => {
    if (!isTag(n)) return;
    lines.push(JSON.stringify({ ptr: pointerOf(n), node: { tag: n.name, attrs: n.attribs, text: textContent(n) } }));
    walk(n.children);
  });
  walk(doc.children);
  const proc = spawnSync("jq", ["-c", `select(.node | (${expr})) | .ptr`], { input: lines.join("\n"), encoding: "utf8" });
  const code = (proc.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT") throw new JiraError("--jq needs the `jq` binary on PATH");
  // A jq that refuses the expression may quit before it is written to (EPIPE): its own exit and message say why.
  if (proc.error && !(code === "EPIPE" && proc.status)) throw new JiraError(`jq failed: ${proc.error.message}`);
  if (proc.status !== 0) throw new JiraError(`jq exited ${proc.status}:\n${proc.stderr.trim()}`);
  return proc.stdout.split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as string);
}

/** Descending pointer order edits later siblings first, so an earlier index never shifts under a later edit. */
export function sortKey(a: string, b: string): number {
  const pa = parts(a), pb = parts(b);
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) if (pa[i] !== pb[i]) return (pa[i] as number) - (pb[i] as number);
  return pa.length - pb.length;
}

export type Op = "replace" | "before" | "after" | "append" | "delete" | "text";
export const OPS: readonly Op[] = ["replace", "before", "after", "append", "delete", "text"];

/** The nodes of an HTML fragment, detached and ready to insert; a fragment with no node is refused. */
export function fragment(html: unknown, what: string): ChildNode[] {
  if (typeof html !== "string" || html.trim() === "") throw new JiraError(`the ${what} op needs html: an HTML fragment string`);
  const nodes = [...parse(html).children];
  if (nodes.length === 0) throw new JiraError(`the ${what} op needs html: the fragment has no node`);
  return nodes;
}

export function applyOp(doc: Document, ptr: string, op: Op, payload: unknown): void {
  const { container, node } = locate(doc, ptr);
  if (container === undefined) throw new JiraError("refusing to edit the document root — select a node inside it");
  const target = node as ChildNode;
  switch (op) {
    case "replace":
      for (const n of fragment(payload, op)) prepend(target, n);
      removeElement(target);
      return;
    case "delete":
      removeElement(target);
      return;
    case "before":
      for (const n of fragment(payload, op)) prepend(target, n);
      return;
    case "after":
      for (const n of fragment(payload, op).reverse()) append(target, n);
      return;
    case "append":
      if (!isTag(target)) throw new JiraError(`${ptr} is not an element — append needs one`);
      for (const n of fragment(payload, op)) appendChild(target, n);
      return;
    case "text":
      if (isTag(target)) {
        for (const k of [...target.children]) removeElement(k);
        appendChild(target, new Text(String(payload)));
      } else (target as Text).data = String(payload);
      return;
    default:
      throw new JiraError(`unknown op ${String(op)}`);
  }
}

// ---- display helpers; a snapshot is the HTML of the node it was taken from

export function summary(snapshot: unknown): string {
  const first = parse(String(snapshot)).children[0];
  if (!first) return "(empty)";
  const txt = textContent(first).trim();
  const tag = isTag(first) ? first.name : "text";
  return txt ? `${tag} ${JSON.stringify(txt.slice(0, 50))}` : tag;
}

/** A drift line shows the node's text; a node without text shows its HTML instead. */
export function shown(snapshot: unknown): string {
  const txt = textContent(parse(String(snapshot)).children).trim();
  return txt ? JSON.stringify(txt) : String(snapshot).slice(0, 120);
}

export const nodeHtml = (doc: Document, ptr: string): string => htmlOf(locate(doc, ptr).node);

/** Undefined when the serialized document survives parse then serialize unchanged, else why not. Cheap sanity check; the server's rejection text is the real validation. */
export function roundTrip(doc: Document): string | undefined {
  const once = serialize(doc);
  const twice = serialize(parse(once));
  return once === twice ? undefined : `serialize(parse(html)) differs from html near: ${once.slice(0, 120)}`;
}
