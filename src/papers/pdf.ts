/** Reads any PDF (a web URL or bytes, e.g. a Telegram document): its text per page with pdf.js (unpdf), and one page as an image with pdftoppm. */

const MAX_BYTES = 50_000_000;

/** The slice of unpdf (pdf.js for Node, no native deps) used here; imported by a variable name so typecheck does not need it installed. */
const UNPDF: string = "unpdf";
type Unpdf = {
  getDocumentProxy(data: Uint8Array): Promise<unknown>;
  extractText(doc: unknown, options: { mergePages: false }): Promise<{ totalPages: number; text: string[] }>;
};

/** Downloads a PDF over http(s); throws when the response is not a PDF or is too large. */
export async function fetchPdf(url: string): Promise<Uint8Array> {
  const u = new URL(url.trim());
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("Only http(s) PDF urls.");
  const res = await fetch(u, { headers: { "user-agent": "Mozilla/5.0 rhobot pdf_read" }, redirect: "follow", signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`PDF fetch failed: ${res.status} ${u}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length > MAX_BYTES) throw new Error(`PDF too large (${bytes.length} bytes).`);
  if (!isPdf(bytes)) throw new Error(`Not a PDF (content-type ${res.headers.get("content-type") ?? "?"}); read it as a web page instead.`);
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

/** The text of the chosen pages, each under a "--- page N ---" marker, cut at maxChars. */
export async function pdfText(bytes: Uint8Array, pages?: string, maxChars = 60_000): Promise<string> {
  const { getDocumentProxy, extractText } = (await import(UNPDF)) as Unpdf;
  const doc = await getDocumentProxy(new Uint8Array(bytes));
  const { totalPages, text } = await extractText(doc, { mergePages: false });
  const chosen = pageList(pages, totalPages);
  const body = chosen.map((p) => `--- page ${p} ---\n${(text[p - 1] ?? "").replace(/[ \t]+/g, " ").trim()}`).join("\n\n");
  const empty = chosen.every((p) => (text[p - 1] ?? "").trim() === "");
  const head = `[PDF: ${totalPages} pages; showing ${pages ?? "all"}]${empty ? "\n(no text layer on these pages: it is likely scanned or slides as images; render a page with page_image to look at it)" : ""}`;
  const all = `${head}\n\n${body}`;
  return all.length > maxChars ? `${all.slice(0, maxChars)}\n\n[truncated at ${maxChars} of ${all.length} chars; pass pages to read the rest]` : all;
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
