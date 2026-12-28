import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** A search's answer, kept once it has something in it: catalogues change, and the same note must go on giving the same video. */
export async function keptAnswer<T>(dir: string, asked: string, ask: () => Promise<T[]>): Promise<T[]> {
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${createHash("sha256").update(asked).digest("hex").slice(0, 16)}.json`);
  if (existsSync(file)) return JSON.parse(await readFile(file, "utf8")) as T[];
  const got = await ask();
  if (got.length > 0) await writeFile(file, JSON.stringify(got));
  return got;
}
