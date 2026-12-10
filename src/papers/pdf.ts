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

/** One page as a PNG via pdftoppm (poppler). */
export async function pdfPageImage(bytes: Uint8Array, page: number): Promise<{ data: string; mimeType: string }> {
  const { execFile } = await import("node:child_process");
  const { mkdtemp, readFile, readdir, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "pdf-"));
  try {
    await writeFile(join(dir, "p.pdf"), bytes);
    await new Promise<void>((resolve, reject) => execFile("pdftoppm", ["-png", "-r", "110", "-f", String(page), "-l", String(page), join(dir, "p.pdf"), join(dir, "out")], (e) => (e ? reject(new Error(`pdftoppm failed (is poppler installed? brew install poppler): ${e.message}`)) : resolve())));
    const file = (await readdir(dir)).find((f) => f.startsWith("out") && f.endsWith(".png"));
    if (!file) throw new Error(`Page ${page} not found.`);
    return { data: (await readFile(join(dir, file))).toString("base64"), mimeType: "image/png" };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
