/** Reads a PDF's bytes (from web_read, or a Telegram document): its text per page with pdf.js (unpdf), and one page as an image with pdftoppm. */

/** The slice of unpdf (pdf.js for Node, no native deps) used here; imported by a variable name so typecheck does not need it installed. */
const UNPDF: string = "unpdf";
type Unpdf = {
  getDocumentProxy(data: Uint8Array, options: { BinaryDataFactory: unknown; cMapUrl: string; cMapPacked: boolean; useWorkerFetch: boolean }): Promise<unknown>;
  extractText(doc: unknown, options: { mergePages: false }): Promise<{ totalPages: number; text: string[] }>;
};

/** Adobe's character tables for Japanese, Korean and Chinese fonts. unpdf leaves them out, and without them that text vanishes from the page. */
const CMAP_URL = "https://cdn.jsdelivr.net/npm/pdfjs-dist@6.4.299/cmaps/";
const cmaps = new Map<string, Uint8Array>();

async function cmap(filename: string): Promise<Uint8Array> {
  const known = cmaps.get(filename);
  if (known) return known;
  if (!/^[\w-]+\.bcmap$/.test(filename)) throw new Error(`not a character table: ${filename}`);
  const res = await fetch(CMAP_URL + filename, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`character table ${filename}: HTTP ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  cmaps.set(filename, bytes);
  return bytes;
}

export const isPdf = (bytes: Uint8Array) => Buffer.from(bytes.subarray(0, 1024)).toString("latin1").includes("%PDF-");

/** "3", "2-5", "1,4,7-9" → sorted page numbers within 1..total; undefined → every page. */
export function pageList(spec: string | undefined, total: number): number[] {
  if (spec === undefined || spec.trim() === "") return Array.from({ length: total }, (_, i) => i + 1);
  const out = new Set<number>();
  for (const part of spec.split(",")) {
    const m = /^\s*(\d+)\s*(?:-\s*(\d+))?\s*$/.exec(part);
    if (!m) throw new Error(`Bad page range "${part}"; use e.g. 3, 2-5 or 1,4,7-9.`);
    const from = Number(m[1]);
    const to = m[2] === undefined ? from : Number(m[2]);
    for (let p = from; p <= Math.min(to, total); p++) if (p >= 1) out.add(p);
  }
  return [...out].sort((a, b) => a - b);
}

/** Page numbers as a short range spec: [1,2,3,7,9,10] → "1-3,7,9-10". */
export function rangeSpec(pages: number[]): string {
  const out: string[] = [];
  for (let i = 0; i < pages.length; i++) {
    let j = i;
    while (j + 1 < pages.length && pages[j + 1] === pages[j]! + 1) j++;
    out.push(j === i ? String(pages[i]) : `${pages[i]}-${pages[j]}`);
    i = j;
  }
  return out.join(",");
}

/**
 * Whole pages that fit in maxChars after head, so a cut never lands mid-page and the reader is told exactly which pages are
 * left (PageIndex's contract: a trimmed result names the omitted pages to request next, instead of a silent char cut).
 */
export function fitPages(head: string, sections: { page: number; text: string }[], maxChars: number): string {
  const kept: string[] = [];
  let used = head.length;
  let i = 0;
  for (; i < sections.length; i++) {
    const s = `--- page ${sections[i]!.page} ---\n${sections[i]!.text}`;
    if (used + 2 + s.length > maxChars) break;
    kept.push(s);
    used += 2 + s.length;
  }
  if (i === sections.length) return [head, ...kept].join("\n\n");
  if (kept.length === 0) {
    // One page alone is over the limit: show its start rather than nothing, and say so.
    const s = `--- page ${sections[0]!.page} ---\n${sections[0]!.text}`;
    kept.push(`${s.slice(0, Math.max(0, maxChars - head.length - 200))}\n[page ${sections[0]!.page} cut: it alone is over ${maxChars} chars]`);
    i = 1;
  }
  const shown = sections.slice(0, i).map((s) => s.page);
  const left = sections.slice(i).map((s) => s.page);
  const note = `[showed pages ${rangeSpec(shown)} of those requested; omitted pages ${rangeSpec(left)}: pass pages "${rangeSpec(left)}" (or a narrower range) to read them]`;
  return [head, ...kept, note].join("\n\n");
}

type Outline = { title: string; dest: unknown; items?: Outline }[];
type OutlineDoc = { getOutline?(): Promise<Outline | null>; getDestination?(id: string): Promise<unknown[] | null>; getPageIndex?(ref: unknown): Promise<number> };

/** The PDF's built-in table of contents as "title … p.N" lines (nested by indent), or "" when it has none. */
async function outlineLines(doc: OutlineDoc, limit = 120): Promise<string> {
  try {
    const outline = await doc.getOutline?.();
    if (!outline?.length) return "";
    const lines: string[] = [];
    const walk = async (items: Outline, depth: number) => {
      for (const it of items) {
        if (lines.length >= limit) return;
        let page = "";
        try {
          const dest = typeof it.dest === "string" ? await doc.getDestination?.(it.dest) : it.dest;
          if (Array.isArray(dest) && dest[0] != null) page = ` … p.${typeof dest[0] === "number" ? dest[0] + 1 : (await doc.getPageIndex!(dest[0])) + 1}`;
        } catch { /* an outline entry without a resolvable page still names a section */ }
        lines.push(`${"  ".repeat(depth)}${it.title.trim()}${page}`);
        if (it.items?.length) await walk(it.items, depth + 1);
      }
    };
    await walk(outline, 0);
    return lines.join("\n");
  } catch {
    return "";
  }
}

/** Pages over which a whole-document read starts with the outline, so the reader picks a narrow range instead of the whole. */
const STRUCTURE_FIRST_PAGES = 20;

/** The text of the chosen pages, each under a "--- page N ---" marker, cut at a page boundary within maxChars. */
export async function pdfText(bytes: Uint8Array, pages?: string, maxChars = 60_000): Promise<string> {
  const { getDocumentProxy, extractText } = (await import(UNPDF)) as Unpdf;
  const missing = new Set<string>();
  // pdf.js asks this for its data files; its own Node version only reads local paths.
  class BinaryDataFactory {
    async fetch({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> {
      if (kind !== "cMapUrl") throw new Error(`no ${kind} data here`);
      try {
        return await cmap(filename);
      } catch (e) {
        missing.add(filename.replace(/\.bcmap$/, ""));
        throw e;
      }
    }
  }
  const doc = await getDocumentProxy(new Uint8Array(bytes), { BinaryDataFactory, cMapUrl: CMAP_URL, cMapPacked: true, useWorkerFetch: false });
  const { totalPages, text } = await extractText(doc, { mergePages: false });
  const chosen = pageList(pages, totalPages);
  const sections = chosen.map((p) => ({ page: p, text: (text[p - 1] ?? "").replace(/[ \t]+/g, " ").trim() }));
  const empty = sections.every((s) => s.text === "");
  const whole = pages === undefined || pages.trim() === "";
  const outline = whole && totalPages > STRUCTURE_FIRST_PAGES ? await outlineLines(doc as OutlineDoc) : "";
  const head = [
    `[PDF: ${totalPages} pages; showing ${pages ?? "all"}]`,
    missing.size ? `(text is missing here: the character tables ${[...missing].join(", ")} for its Japanese, Korean or Chinese fonts could not be fetched; try again, or look at a page with page_image)` : empty ? "(no text layer on these pages: it is likely scanned or slides as images; render a page with page_image to look at it)" : "",
    outline ? `[outline: pick the sections you need and pass their pages]\n${outline}` : "",
  ].filter(Boolean).join("\n");
  return fitPages(head, sections, maxChars);
}

const DPI = 110;

/** JXA (JavaScript for Automation, in every macOS) rendering one page with PDFKit: argv = pdf path, page (1-based), out png path, dpi. */
const PDFKIT_RENDER = `ObjC.import("PDFKit"); ObjC.import("AppKit");
function run(argv) {
  const doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(argv[0]));
  if (doc.isNil()) throw new Error("cannot open the PDF");
  const index = Number(argv[1]) - 1;
  if (index < 0 || index >= doc.pageCount) throw new Error("page not found");
  const page = doc.pageAtIndex(index);
  const box = page.boundsForBox(0);
  const scale = Number(argv[3]) / 72;
  const image = page.thumbnailOfSizeForBox($.NSMakeSize(box.size.width * scale, box.size.height * scale), 0);
  const png = $.NSBitmapImageRep.imageRepWithData(image.TIFFRepresentation).representationUsingTypeProperties(4, $.NSDictionary.dictionary);
  if (!png.writeToFileAtomically(argv[2], true)) throw new Error("cannot write the PNG");
}`;

/** One page as a PNG: pdftoppm (poppler) when installed, else PDFKit through osascript on macOS. */
export async function pdfPageImage(bytes: Uint8Array, page: number): Promise<{ data: string; mimeType: string }> {
  const { execFile } = await import("node:child_process");
  const { mkdtemp, readFile, readdir, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const run = (cmd: string, args: string[]) => new Promise<void>((resolve, reject) => execFile(cmd, args, { timeout: 60_000 }, (e, _out, err) => (e ? reject(Object.assign(new Error(`${cmd}: ${String(err).trim() || e.message}`), { code: (e as NodeJS.ErrnoException).code })) : resolve())));
  const dir = await mkdtemp(join(tmpdir(), "pdf-"));
  try {
    const pdf = join(dir, "p.pdf");
    await writeFile(pdf, bytes);
    try {
      await run("pdftoppm", ["-png", "-r", String(DPI), "-f", String(page), "-l", String(page), pdf, join(dir, "out")]);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT" || process.platform !== "darwin") throw e;
      await writeFile(join(dir, "render.js"), PDFKIT_RENDER);
      await run("osascript", ["-l", "JavaScript", join(dir, "render.js"), pdf, String(page), join(dir, "out.png"), String(DPI)]);
    }
    const file = (await readdir(dir)).find((f) => f.startsWith("out") && f.endsWith(".png"));
    if (!file) throw new Error(`Page ${page} not found.`);
    return { data: (await readFile(join(dir, file))).toString("base64"), mimeType: "image/png" };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
