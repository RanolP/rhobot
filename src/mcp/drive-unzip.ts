import { inflateRawSync } from "node:zlib";

/**
 * Unpacks a zip that sits in Google Drive into a Drive folder, through the hub's Drive MCP server (drive__*): the bytes
 * go Drive -> rhobot -> Drive in process and never pass through the model's context, which a base64 download would fill.
 */

export type HubCall = (name: string, args: Record<string, unknown>) => Promise<unknown>;

type Entry = { path: string; data: Buffer };

/** The JSON a Drive MCP tool answered with (its first text content), or throws with the server's error text. */
const json = (result: unknown): Record<string, unknown> => {
  const r = result as { content?: { type?: string; text?: string }[]; isError?: boolean; structuredContent?: unknown };
  const text = r.content?.find((c) => c.type === "text" && typeof c.text === "string")?.text;
  if (r.isError) throw new Error(text ?? "drive call failed");
  if (r.structuredContent && typeof r.structuredContent === "object") return r.structuredContent as Record<string, unknown>;
  if (text === undefined) throw new Error("drive call returned no text");
  return JSON.parse(text) as Record<string, unknown>;
};

const utf8 = new TextDecoder("utf-8", { fatal: true });

/** Entry names: UTF-8 when flagged or valid, else as the maker's Windows wrote them (it leaves the flag off). */
const decodeName = (bytes: Buffer, flaggedUtf8: boolean, windows: "euc-kr" | "shift_jis"): string => {
  if (flaggedUtf8) return bytes.toString("utf8");
  try {
    return utf8.decode(bytes);
  } catch {
    return new TextDecoder(windows).decode(bytes);
  }
};

/** Reads every file entry of a zip (store and deflate; no zip64, no encryption). Directories and macOS metadata are left out. windows: how names that are not UTF-8 are written, by the country the zip comes from. */
export function readZip(zip: Buffer, windows: "euc-kr" | "shift_jis" = "euc-kr"): Entry[] {
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("not a zip (no end of central directory)");
  const count = zip.readUInt16LE(eocd + 10);
  let at = zip.readUInt32LE(eocd + 16);
  if (count === 0xffff || at === 0xffffffff) throw new Error("zip64 archives are not supported");
  const entries: Entry[] = [];
  for (let n = 0; n < count; n++) {
    if (zip.readUInt32LE(at) !== 0x02014b50) throw new Error("broken central directory");
    const flags = zip.readUInt16LE(at + 8);
    const method = zip.readUInt16LE(at + 10);
    const compressed = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const commentLength = zip.readUInt16LE(at + 32);
    const local = zip.readUInt32LE(at + 42);
    const path = decodeName(zip.subarray(at + 46, at + 46 + nameLength), (flags & 0x800) !== 0, windows).replace(/\\/g, "/");
    at += 46 + nameLength + extraLength + commentLength;
    if (path.endsWith("/") || path.startsWith("__MACOSX/") || path.split("/").pop() === ".DS_Store") continue;
    if ((flags & 1) !== 0) throw new Error(`${path}: encrypted entries are not supported`);
    if (zip.readUInt32LE(local) !== 0x04034b50) throw new Error(`${path}: broken local header`);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const raw = zip.subarray(start, start + compressed);
    if (method === 0) entries.push({ path, data: Buffer.from(raw) });
    else if (method === 8) entries.push({ path, data: inflateRawSync(raw) });
    else throw new Error(`${path}: compression method ${method} is not supported`);
  }
  return entries;
}

const MIME: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", bmp: "image/bmp", psd: "image/vnd.adobe.photoshop",
  pdf: "application/pdf", zip: "application/zip", txt: "text/plain", json: "application/json", html: "text/html",
  mp3: "audio/mpeg", wav: "audio/wav", flac: "audio/flac", ogg: "audio/ogg", m4a: "audio/mp4", mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm",
};
const mimeOf = (name: string) => MIME[name.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";

/** "X-20261212T084849Z-1-001.zip" (Drive's folder-download name) -> "X". */
export const zipBaseName = (title: string) => title.replace(/\.zip$/i, "").replace(/-\d{8}T\d{6}Z-\d+-\d+$/, "").trim();

/**
 * Unzips Drive file fileId into a new folder named folderTitle (default: the zip's name without Drive's download suffix)
 * under parentId. A zip whose entries all sit in one top folder is flattened into the new folder. Each file is uploaded as
 * is (no conversion to Google formats); a file that fails is reported and the rest go on. The zip itself is left in place.
 */
export async function driveUnzip(call: HubCall, input: { fileId: string; parentId: string; folderTitle?: string }) {
  const downloaded = json(await call("drive__download_file_content", { fileId: input.fileId }));
  const base64 = downloaded["content"];
  if (typeof base64 !== "string") throw new Error("download returned no content");
  let entries = readZip(Buffer.from(base64, "base64"));
  if (entries.length === 0) throw new Error("the zip has no files");
  const tops = new Set(entries.map((e) => (e.path.includes("/") ? e.path.split("/")[0] : "")));
  if (tops.size === 1 && !tops.has("")) {
    const top = [...tops][0]!;
    entries = entries.map((e) => ({ ...e, path: e.path.slice(top.length + 1) }));
  }
  const title = input.folderTitle ?? zipBaseName(String(downloaded["title"] ?? "unzipped"));
  const mkdir = async (name: string, parentId: string) => String(json(await call("drive__create_file", { title: name, parentId, contentMimeType: "application/vnd.google-apps.folder" }))["id"]);
  const root = await mkdir(title, input.parentId);
  const folders = new Map<string, string>([["", root]]);
  const folderOf = async (dir: string): Promise<string> => {
    const known = folders.get(dir);
    if (known !== undefined) return known;
    const cut = dir.lastIndexOf("/");
    const id = await mkdir(dir.slice(cut + 1), await folderOf(cut < 0 ? "" : dir.slice(0, cut)));
    folders.set(dir, id);
    return id;
  };
  const uploaded: string[] = [];
  const failed: { path: string; error: string }[] = [];
  for (const entry of entries) {
    const cut = entry.path.lastIndexOf("/");
    const name = entry.path.slice(cut + 1);
    try {
      const parentId = await folderOf(cut < 0 ? "" : entry.path.slice(0, cut));
      await call("drive__create_file", { title: name, parentId, base64Content: entry.data.toString("base64"), contentMimeType: mimeOf(name), disableConversionToGoogleType: true }).then(json);
      uploaded.push(entry.path);
    } catch (error) {
      failed.push({ path: entry.path, error: (error instanceof Error ? error.message : String(error)).slice(0, 200) });
    }
  }
  return { folderId: root, folderTitle: title, files: uploaded.length, folders: folders.size - 1, uploaded: uploaded.slice(0, 100), failed };
}
