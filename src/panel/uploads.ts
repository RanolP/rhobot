// Files put into a chat message: where they are kept, and the marks that name them in its text.
import { randomBytes } from "node:crypto";
import { createWriteStream, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";

/**
 * How a pasted image rides in a web chat message's text: the agent reads the file at that path; the chat shows the image.
 * A typed mark is stripped, so this and FILE_MARK match only what the panel writes (an absolute path), not words like [이미지: a.png].
 */
export const IMAGE_MARK = /\n?\[이미지: (\/[^\]\n]*?\.(?:png|jpe?g|gif|webp))\]/g;
const IMAGE_EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
/** Saves one pasted image (a data: URL) under dir; undefined when it is not a supported image. */
export function saveUpload(dir: string, dataUrl: string): string | undefined {
  const m = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!m) return undefined;
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}.${IMAGE_EXT[m[1]!]}`);
  writeFileSync(path, Buffer.from(m[2]!, "base64"));
  return path;
}

/** How an attached file rides in a web chat message's text: the agent opens the path (a zip also names the folder it was unpacked to). */
export const FILE_MARK = /\n?\[파일: \/[^\]\n]+ \(\d+ bytes\)[^\]\n]*\]/g;
/**
 * Saves one attached file of any kind (a data: URL) as dir/<unique>/<its own name>, so the agent sees the real name.
 * A zip is also unpacked beside it, and a .mid gets its notes as text, so both can be read without another tool.
 * Returns the line for the message.
 */
export async function saveBlob(dir: string, name: string, source: AsyncIterable<Uint8Array>): Promise<string> {
  const safe = (name.split(/[\\/]/).pop() ?? "").replace(/[\x00-\x1f\]]/g, "").trim().slice(0, 120) || "file";
  const folder = join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}`);
  mkdirSync(folder, { recursive: true });
  const path = join(folder, safe);
  // Streamed to disk, so a file of any size reaches the agent as a path and never rides in a message or in memory.
  await pipeline(source, createWriteStream(path));
  const size = statSync(path).size;
  if (/\.midi?$/i.test(safe)) {
    try {
      const { midiText } = await import("./midi-text.ts");
      writeFileSync(`${path}.txt`, midiText(readFileSync(path)));
      return `[파일: ${path} (${size} bytes), 음 목록 ${path}.txt]`;
    } catch (error) {
      return `[파일: ${path} (${size} bytes), 음 풀기 실패: ${error instanceof Error ? error.message : String(error)}]`;
    }
  }
  if (!/\.zip$/i.test(safe)) return `[파일: ${path} (${size} bytes)]`;
  const bytes = readFileSync(path);
  try {
    const { readZip } = await import("../mcp/drive-unzip.ts");
    const out = join(folder, safe.replace(/\.zip$/i, ""));
    let n = 0;
    for (const e of readZip(bytes)) {
      const rel = e.path.split("/").filter((p) => p !== "" && p !== "." && p !== "..").join("/");
      if (rel === "") continue;
      mkdirSync(dirname(join(out, rel)), { recursive: true });
      writeFileSync(join(out, rel), e.data);
      n++;
    }
    return `[파일: ${path} (${bytes.length} bytes), 풀린 폴더 ${out} (${n}개)]`;
  } catch (error) {
    return `[파일: ${path} (${bytes.length} bytes), 압축 풀기 실패: ${error instanceof Error ? error.message : String(error)}]`;
  }
}
