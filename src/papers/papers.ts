/** Reads an arXiv / Hugging Face paper: metadata from the arXiv API, body from the arXiv HTML (ar5iv-style) page, falling back to the HF markdown. */

const ID = /(\d{4}\.\d{4,5})(v\d+)?/;
const OLD_ID = /([a-z-]+(?:\.[A-Z]{2})?\/\d{7})(v\d+)?/;

/** The arXiv id inside a bare id or an arxiv.org / huggingface.co/papers / alphaxiv URL; throws when there is none. */
export function paperId(input: string): string {
  const text = input.trim();
  const m = ID.exec(text) ?? OLD_ID.exec(text);
  if (!m) throw new Error(`No arXiv id or DOI found in "${input}". Give an arXiv id like 2401.12345, an arxiv.org / huggingface.co/papers URL, or a DOI (10.xxxx/...).`);
  return m[1]! + (m[2] ?? "");
}

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|nav|header|footer)[\s\S]*?<\/\1>/gi, "")
    .replace(/<math[\s\S]*?<\/math>/gi, (math) => /alttext="([^"]*)"/.exec(math)?.[1] ?? "")
    .replace(/<\/(p|div|h[1-6]|li|tr|section|figure|figcaption)>|<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n\n")
    .trim();
}

async function get(url: string): Promise<string | undefined> {
  const res = await fetch(url, { headers: { "user-agent": "rhobot paper_read" }, redirect: "follow", signal: AbortSignal.timeout(30_000) });
  return res.ok ? await res.text() : undefined;
}

export type Figure = { index: number; url: string; caption: string };

/** The figures of a paper's arXiv HTML page: image url and caption, in order. Empty when the paper has no HTML version. */
export async function listFigures(input: string): Promise<Figure[]> {
  const id = paperId(input);
  // The page redirects to the versioned url (…/html/1706.03762v7); relative image paths resolve against that.
  const res = await fetch(`https://arxiv.org/html/${id}`, { headers: { "user-agent": "rhobot paper_read" }, redirect: "follow", signal: AbortSignal.timeout(30_000) }).catch(() => undefined);
  if (!res?.ok) return [];
  const html = await res.text();
  let base = res.url.replace(/\/?$/, "/");
  if (!/v\d+\/$/.test(base)) {
    // No redirect to a versioned url: images live under the latest version, which the arXiv API entry id names.
    const meta = await get(`https://export.arxiv.org/api/query?id_list=${encodeURIComponent(id.replace(/v\d+$/, ""))}`).catch(() => undefined);
    const versioned = meta ? /<id>[^<]*\/abs\/([^<]*v\d+)<\/id>/.exec(meta)?.[1] : undefined;
    if (versioned) base = `https://arxiv.org/html/${versioned}/`;
  }
  const out: Figure[] = [];
  for (const m of html.matchAll(/<figure[\s\S]*?<\/figure>/gi)) {
    const img = /<img[^>]*\ssrc="([^"]+)"/i.exec(m[0])?.[1];
    if (!img || /\.svg(\?|$)/i.test(img)) continue;
    const cap = /<figcaption[\s\S]*?<\/figcaption>/i.exec(m[0])?.[0];
    out.push({ index: out.length + 1, url: new URL(img, /^[\w.\/-]*\d{4,7}v\d+\//.test(img) ? "https://arxiv.org/html/" : base).toString(), caption: cap ? htmlToText(cap) : "" });
  }
  return out;
}

/** One image (a figure url from listFigures) as base64, capped at 8 MB. */
export async function fetchImage(url: string): Promise<{ data: string; mimeType: string }> {
  const u = new URL(url);
  if (u.protocol !== "https:" || !/(^|\.)(arxiv\.org|huggingface\.co|hf\.co)$/.test(u.hostname)) throw new Error("Only https arxiv.org / huggingface.co images are allowed.");
  const res = await fetch(u, { redirect: "follow", signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`Image fetch failed: ${res.status} ${u}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length > 8_000_000) throw new Error("Image too large.");
  const mimeType = (res.headers.get("content-type") ?? "image/png").split(";")[0]!;
  if (!/^image\/(png|jpeg|gif|webp)$/.test(mimeType)) throw new Error(`Unsupported image type ${mimeType}.`);
  return { data: bytes.toString("base64"), mimeType };
}

/** One PDF page rendered to PNG with pdftoppm (poppler), for papers without an HTML version. */
export async function renderPdfPage(input: string, page: number): Promise<{ data: string; mimeType: string }> {
  const { execFile } = await import("node:child_process");
  const { mkdtemp, readFile, readdir, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const id = paperId(input);
  const res = await fetch(`https://arxiv.org/pdf/${id}`, { redirect: "follow", signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`PDF fetch failed: ${res.status}`);
  const dir = await mkdtemp(join(tmpdir(), "paper-"));
  try {
    await writeFile(join(dir, "p.pdf"), Buffer.from(await res.arrayBuffer()));
    await new Promise<void>((resolve, reject) => execFile("pdftoppm", ["-png", "-r", "110", "-f", String(page), "-l", String(page), join(dir, "p.pdf"), join(dir, "out")], (e) => (e ? reject(new Error(`pdftoppm failed (is poppler installed?): ${e.message}`)) : resolve())));
    const file = (await readdir(dir)).find((f) => f.startsWith("out") && f.endsWith(".png"));
    if (!file) throw new Error(`Page ${page} not found.`);
    return { data: (await readFile(join(dir, file))).toString("base64"), mimeType: "image/png" };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const tag = (xml: string, name: string) => new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`).exec(xml)?.[1]?.replace(/\s+/g, " ").trim();

const DOI = /\b(10\.\d{4,9}\/[^\s"<>?#]+)/i;

/** The DOI in a bare DOI or a doi.org / publisher URL, unless it is an arXiv DOI (10.48550/arXiv.…), which the arXiv path reads. */
export function paperDoi(input: string): string | undefined {
  const doi = DOI.exec(decodeURIComponent(input.trim()))?.[1]?.replace(/[.,;)\]]+$/, "");
  return doi && !/^10\.48550\//.test(doi) ? doi : undefined;
}

type OaLocation = { pdf_url?: string | null; landing_page_url?: string | null; version?: string | null; license?: string | null; source?: { display_name?: string } | null };
type OpenAlexWork = {
  display_name?: string;
  publication_date?: string;
  ids?: { arxiv?: string };
  authorships?: { author?: { display_name?: string } }[];
  abstract_inverted_index?: Record<string, number[]> | null;
  open_access?: { is_oa?: boolean; oa_status?: string };
  best_oa_location?: OaLocation | null;
  locations?: OaLocation[];
};

/** OpenAlex keeps abstracts as word → positions; this puts the words back in order. */
export function invertedAbstract(index: Record<string, number[]> | null | undefined): string {
  if (!index) return "";
  const words: string[] = [];
  for (const [word, positions] of Object.entries(index)) for (const p of positions) words[p] = word;
  return words.filter((w) => w !== undefined).join(" ");
}

/** A non-arXiv paper by DOI: metadata and the legal open-access copy from OpenAlex (the same data as Unpaywall, no key or email needed), then that copy's text. */
async function readDoi(doi: string, maxChars: number): Promise<string> {
  const res = await fetch(`https://api.openalex.org/works/doi:${encodeURIComponent(doi)}`, { headers: { "user-agent": "rhobot paper_read" }, signal: AbortSignal.timeout(30_000) });
  if (res.status === 404) throw new Error(`DOI ${doi} not found in OpenAlex.`);
  if (!res.ok) throw new Error(`OpenAlex lookup failed: ${res.status}`);
  const work = (await res.json()) as OpenAlexWork;
  const oa = work.best_oa_location;
  const head = [
    `https://doi.org/${doi}`,
    `Title: ${work.display_name ?? ""}`,
    `Authors: ${(work.authorships ?? []).map((a) => a.author?.display_name).filter(Boolean).join(", ")}`,
    `Published: ${work.publication_date ?? ""}`,
    `Open access: ${work.open_access?.oa_status ?? "unknown"}${oa ? ` (${oa.version ?? "?"}, ${oa.license ?? "no license info"}, ${oa.source?.display_name ?? "?"})` : ""}`,
    `Abstract: ${invertedAbstract(work.abstract_inverted_index)}`,
  ];
  // An arXiv copy reads best through the arXiv path (HTML with math and figures).
  const arxiv = [work.ids?.arxiv ?? "", ...[oa, ...(work.locations ?? [])].map((l) => l?.landing_page_url ?? l?.pdf_url ?? "")].find((u) => /arxiv\.org\/(abs|pdf)\//.test(u));
  if (arxiv) return `${head.join("\n")}\n(full text below is the arXiv version, which may differ from the published one)\n\n${await readPaper(arxiv, maxChars)}`;
  let body: string | undefined;
  let note = "(no legal open-access copy found: only the metadata above)";
  if (oa?.pdf_url) {
    const { fetchPdf, pdfText } = await import("./pdf.ts");
    body = await fetchPdf(oa.pdf_url).then((b) => pdfText(b, undefined, maxChars)).catch((e) => { note = `(open-access PDF at ${oa.pdf_url} could not be read: ${(e as Error).message})`; return undefined; });
  }
  if (!body && oa?.landing_page_url) {
    const html = await get(oa.landing_page_url).catch(() => undefined);
    if (html) body = htmlToText(html);
    else note = `(open-access copy at ${oa.landing_page_url} could not be fetched)`;
  }
  const text = body ?? note;
  const cut = text.length > maxChars ? `${text.slice(0, maxChars)}\n\n[truncated at ${maxChars} of ${text.length} chars]` : text;
  return `${head.join("\n")}\n\n${cut}`;
}

export async function readPaper(input: string, maxChars = 60_000): Promise<string> {
  const doi = paperDoi(input);
  if (doi) return readDoi(doi, maxChars);
  const id = paperId(input);
  const bare = id.replace(/v\d+$/, "");
  const meta = await get(`https://export.arxiv.org/api/query?id_list=${encodeURIComponent(bare)}`);
  const entry = meta ? /<entry>([\s\S]*?)<\/entry>/.exec(meta)?.[1] : undefined;
  const head: string[] = [`https://arxiv.org/abs/${id}`, `https://huggingface.co/papers/${bare}`];
  if (entry) {
    const authors = [...entry.matchAll(/<author>\s*<name>([^<]*)<\/name>/g)].map((a) => a[1]).join(", ");
    head.push(`Title: ${tag(entry, "title") ?? ""}`, `Authors: ${authors}`, `Published: ${tag(entry, "published") ?? ""}`, `Abstract: ${tag(entry, "summary") ?? ""}`);
  }
  let body = await get(`https://arxiv.org/html/${id}`).then((h) => (h ? htmlToText(h) : undefined)).catch(() => undefined);
  if (!body) body = await get(`https://huggingface.co/papers/${bare}.md`).catch(() => undefined);
  if (!body && !entry) throw new Error(`Paper ${id} not found.`);
  const text = body ?? "(no full text available: only the abstract; the PDF is at https://arxiv.org/pdf/" + id + ")";
  const cut = text.length > maxChars ? `${text.slice(0, maxChars)}\n\n[truncated at ${maxChars} of ${text.length} chars]` : text;
  return `${head.join("\n")}\n\n${cut}`;
}
