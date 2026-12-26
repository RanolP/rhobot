import { codeBlock } from "./highlight.ts";

/** One weekly "What's New" issue as stored in the shared memory (rhobot/whats-new/<YYYY-Www>.md): its path and raw file text. */
export type WhatsNewIssue = { path: string; text: string };

const esc = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Inline markdown on escaped text: `code`, **bold**, *italic*, [text](http link or /threads/id of the panel). */
export function inline(src: string): string {
  const codes: string[] = [];
  let s = esc(src).replace(/`([^`]+)`/g, (_, c: string) => `\u0000${codes.push(c) - 1}\u0000`);
  s = s
    .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1<i>$2</i>")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
    .replace(/\[([^\]]+)\]\((\/threads\/[A-Za-z0-9_-]+)\)/g, '<a href="$2">$1</a>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i: string) => `<code>${codes[Number(i)]}</code>`);
}

/**
 * A ```flow fence as a diagram: each line is one row of boxes joined by arrows,
 * `A -> B`, or with a label on the arrow, `A -[승인]-> B`. A line starting with `#` is a row caption.
 */
function flow(lines: string[]): string {
  const rows = lines
    .filter((l) => l.trim())
    .map((l) => {
      const cap = /^\s*#\s*(.*)$/.exec(l);
      if (cap) return `<div class="flow-cap">${inline(cap[1] as string)}</div>`;
      const cells: string[] = [];
      const re = /\s*-(?:\[([^\]]*)\])?->\s*/g;
      let last = 0;
      for (let m = re.exec(l); m; m = re.exec(l)) {
        cells.push(`<span class="flow-node">${inline(l.slice(last, m.index).trim())}</span>`);
        cells.push(`<span class="flow-arrow">${m[1] ? `<small>${inline(m[1])}</small>` : ""}→</span>`);
        last = m.index + m[0].length;
      }
      cells.push(`<span class="flow-node">${inline(l.slice(last).trim())}</span>`);
      return `<div class="flow-row">${cells.join("")}</div>`;
    });
  return `<div class="flow">${rows.join("")}</div>`;
}

/** A small, safe markdown subset (headings, lists, quotes, fences, ```flow diagrams, paragraphs) to HTML; raw HTML in the source is escaped. */
export function markdown(src: string): string {
  const out: string[] = [];
  let list: "ul" | "ol" | undefined;
  let para: string[] = [];
  const flushPara = () => {
    if (para.length) out.push(`<p>${inline(para.join(" "))}</p>`);
    para = [];
  };
  const closeList = () => {
    if (list) out.push(`</${list}>`);
    list = undefined;
  };
  const lines = src.replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    if (/^```/.test(line)) {
      flushPara();
      closeList();
      const body: string[] = [];
      for (i++; i < lines.length && !/^```/.test(lines[i] as string); i++) body.push(lines[i] as string);
      out.push(/^```\s*flow\s*$/.test(line) ? flow(body) : codeBlock(esc(body.join("\n")), /^```\s*([\w+-]+)/.exec(line)?.[1] ?? ""));
      continue;
    }
    // A table: a row of cells over a |---|---| line, down to the first line that is no row.
    if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|(?:\s*:?-+:?\s*\|)+\s*$/.test(lines[i + 1] ?? "")) {
      flushPara();
      closeList();
      const cells = (l: string, tag: string) => `<tr>${l.trim().slice(1, -1).split(/(?<!\\)\|/).map((c) => `<${tag}>${inline(c.trim().replace(/\\\|/g, "|"))}</${tag}>`).join("")}</tr>`;
      const rows: string[] = [];
      let j = i + 2;
      for (; j < lines.length && /^\s*\|.*\|\s*$/.test(lines[j] as string); j++) rows.push(cells(lines[j] as string, "td"));
      out.push(`<div class="table"><table><thead>${cells(line, "th")}</thead><tbody>${rows.join("")}</tbody></table></div>`);
      i = j - 1;
      continue;
    }
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    const ul = /^\s*[-*]\s+(.*)$/.exec(line);
    const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    const q = /^>\s?(.*)$/.exec(line);
    if (h) {
      flushPara();
      closeList();
      const level = Math.min(4, (h[1] as string).length + 1);
      out.push(`<h${level}>${inline(h[2] as string)}</h${level}>`);
    } else if (ul || ol) {
      flushPara();
      const kind = ul ? "ul" : "ol";
      if (list !== kind) {
        closeList();
        out.push(`<${kind}>`);
        list = kind;
      }
      // An indented item keeps its place in the one list and is drawn further in.
      const depth = Math.min(2, Math.floor((/^\s*/.exec(line)?.[0].replace(/\t/g, "  ").length ?? 0) / 2));
      out.push(`<li${depth > 0 ? ` class="in${depth}"` : ""}>${inline(((ul ?? ol) as RegExpExecArray)[1] as string)}</li>`);
    } else if (q) {
      flushPara();
      closeList();
      out.push(`<blockquote>${inline(q[1] as string)}</blockquote>`);
    } else if (/^\s*$/.test(line)) {
      flushPara();
      closeList();
    } else if (/^---+\s*$/.test(line)) {
      flushPara();
      closeList();
      out.push("<hr>");
    } else {
      closeList();
      para.push(line.trim());
    }
  }
  flushPara();
  closeList();
  return out.join("");
}

/** An issue's title and description, from its YAML frontmatter, and its body. */
export function issueParts(text: string): { title?: string; description?: string; body: string } {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text.replace(/\r\n/g, "\n"));
  if (!m) return { body: text };
  const field = (k: string) => {
    const v = new RegExp(`^${k}:\\s*(.*)$`, "m").exec(m[1] as string)?.[1]?.trim();
    return v ? v.replace(/^(["'])(.*)\1$/, "$2") : undefined;
  };
  const title = field("title");
  const description = field("description");
  return { ...(title ? { title } : {}), ...(description ? { description } : {}), body: m[2] as string };
}