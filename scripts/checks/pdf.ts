// Checks: reading a PDF, its pages as text and as a picture. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { finish } from "../check-light.ts";

let passed = false;
try {
  // w2c. Regression caught: web_read cut a long PDF mid-page at a char count and only said "pass pages", so the reader did not
  // know which pages it missed (a paper's appendix went unread). The cut must land on a page boundary and name the omitted pages.
  {
    const { fitPages, rangeSpec } = await import("../../src/papers/pdf.ts");
    assert.equal(rangeSpec([1, 2, 3, 7, 9, 10]), "1-3,7,9-10");
    const sections = Array.from({ length: 10 }, (_, i) => ({ page: i + 1, text: "x".repeat(90) }));
    const all = fitPages("[PDF]", sections, 100_000);
    assert.ok(all.includes("--- page 10 ---") && !all.includes("omitted"));
    const cut = fitPages("[PDF]", sections, 500);
    assert.ok(cut.length <= 500 + 200, String(cut.length));
    assert.match(cut, /omitted pages \d+-10: pass pages "\d+-10"/);
    assert.equal(cut.match(/--- page/g)?.length, cut.match(/^x{90}$/gm)?.length, "a page was cut in the middle");
    const big = fitPages("[PDF]", [{ page: 4, text: "y".repeat(5000) }, { page: 5, text: "z" }], 1000);
    assert.match(big, /page 4 cut/);
    assert.match(big, /omitted pages 5/);
  }
  // w2b. Regression caught: web_read's page_image fails on a Mac without poppler (pdftoppm ENOENT) instead of rendering with PDFKit.
  if (process.platform === "darwin") {
    const { pdfPageImage } = await import("../../src/papers/pdf.ts");
    const objs = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 72 72] >>"];
    let pdf = "%PDF-1.4\n";
    const offsets = objs.map((o, i) => { const at = pdf.length; pdf += `${i + 1} 0 obj\n${o}\nendobj\n`; return at; });
    const xref = pdf.length;
    pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    const img = await pdfPageImage(new TextEncoder().encode(pdf), 1);
    assert.equal(img.mimeType, "image/png");
    assert.equal(Buffer.from(img.data, "base64").subarray(1, 4).toString(), "PNG");
    await assert.rejects(() => pdfPageImage(new TextEncoder().encode(pdf), 5));
  }

  // w2b2. Regression caught: a PDF whose Japanese font needs Adobe's character tables loses that text, and the reader is told nothing.
  {
    const { pdfText } = await import("../../src/papers/pdf.ts");
    const content = "BT /F1 12 Tf 10 30 Td <65E5> Tj ET";
    const objs = [
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 72 72] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
      "<< /Type /Font /Subtype /Type0 /BaseFont /Test-Mincho /Encoding /UniJIS-UTF16-H /DescendantFonts [6 0 R] >>",
      "<< /Type /Font /Subtype /CIDFontType0 /BaseFont /Test-Mincho /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 6 >> /DW 1000 /FontDescriptor 7 0 R >>",
      "<< /Type /FontDescriptor /FontName /Test-Mincho /Flags 4 /FontBBox [0 -120 1000 880] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >>",
    ];
    let pdf = "%PDF-1.4\n";
    const offsets = objs.map((o, i) => { const at = pdf.length; pdf += `${i + 1} 0 obj\n${o}\nendobj\n`; return at; });
    const xref = pdf.length;
    pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    const bytes = new TextEncoder().encode(pdf);
    // Two one-entry tables in pdf.js's packed format: character 65E5 is glyph 5, and glyph 5 is U+65E5.
    const tables: Record<string, number[]> = {
      "UniJIS-UTF16-H.bcmap": [0, 0x01, 1, 0x00, 0x00, 0x83, 0xff, 0x7f, 0x41, 1, 0x65, 0xe5, 5],
      "Adobe-Japan1-UCS2.bcmap": [0, 0x81, 1, 0x00, 0x05, 0x65, 0xe5],
    };
    const realFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () => new Response("", { status: 503 })) as typeof fetch;
      assert.match(await pdfText(bytes), /text is missing here: the character tables UniJIS-UTF16-H/);
      globalThis.fetch = (async (url: unknown) => {
        const table = tables[String(url).split("/").pop()!];
        return table ? new Response(new Uint8Array(table)) : new Response("", { status: 404 });
      }) as typeof fetch;
      const text = await pdfText(bytes);
      assert.match(text, /--- page 1 ---\n日/);
      assert.ok(!text.includes("missing"), text);
    } finally {
      globalThis.fetch = realFetch;
    }
  }
  passed = true;
} finally {
  await finish(passed);
}
