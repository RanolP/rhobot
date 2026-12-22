/** How far a charset declaration is looked for. The spec's pre-scan is 1024 bytes, but browsers also honour a later <meta>, so pages rely on it. */
const SCAN_BYTES = 8192;

/**
 * Decode a fetched body in the encoding it declares, in the browsers' order: byte order mark, Content-Type charset, then
 * (HTML and XML only) the XML declaration or <meta charset>. Response.text() always reads UTF-8, which turns older
 * Korean and Japanese pages (EUC-KR, Shift_JIS) into replacement characters. Undeclared or unknown means UTF-8.
 */
export function decodeBody(buf: ArrayBuffer, contentType: string): string {
  const b = new Uint8Array(buf);
  const bom = b[0] === 0xfe && b[1] === 0xff ? "utf-16be" : b[0] === 0xff && b[1] === 0xfe ? "utf-16le" : b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf ? "utf-8" : undefined;
  const label = bom ?? /charset\s*=\s*["']?([^\s"';]+)/i.exec(contentType)?.[1] ?? (contentType === "" || /html|xml/i.test(contentType) ? declared(b) : undefined);
  return decoderFor(label).decode(buf);
}

function declared(bytes: Uint8Array): string | undefined {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, SCAN_BYTES)).replace(/<!--[\s\S]*?-->/g, "");
  const label = /^\s*<\?xml[^>]*\bencoding\s*=\s*["']([^"']+)["']/i.exec(head)?.[1] ?? /<meta\b[^>]*\bcharset\s*=\s*["']?([^\s"'/>;]+)/i.exec(head)?.[1];
  // A declaration readable as ASCII cannot be in UTF-16, so the spec reads that label as UTF-8.
  return label !== undefined && /^utf-?16/i.test(label) ? "utf-8" : label;
}

function decoderFor(label: string | undefined): TextDecoder {
  try {
    return new TextDecoder(label);
  } catch (error) {
    if (error instanceof RangeError) return new TextDecoder();
    throw error;
  }
}
