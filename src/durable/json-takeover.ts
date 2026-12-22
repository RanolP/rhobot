import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { database, STATE_DB } from "./kept.ts";

/**
 * Runs once: moves what is still only in the JSON files from before the state database into it, then deletes the files. A map
 * the database already took over keeps its rows (the file is older). A file that cannot be read stays and is named in the log.
 * This file goes away with the next change, once the log says nothing is left.
 */
export function takeOverJson(dir: string, log: (message: string) => void): void {
  const old = join(dir, "kept");
  const files: [map: string, file: string][] = [
    ...(existsSync(old) ? readdirSync(old).filter((name) => name.endsWith(".json")).map((name): [string, string] => [name.slice(0, -".json".length), join(old, name)]) : []),
    ["discord-asked", join(dir, "discord-dm.json")],
    ["slack-heard", join(dir, "slack-heard.json")],
    ["watch-failing", join(dir, "watch-state.json.failing")],
    ["code-cleanups", join(dir, "code", "cleanups.json")],
  ];
  let [moved, removed, left] = [0, 0, 0];
  try {
    const db = database(join(dir, STATE_DB));
    db.exec("CREATE TABLE IF NOT EXISTS imported (map TEXT PRIMARY KEY) STRICT");
    for (const [map, file] of files) {
      if (!existsSync(file)) continue;
      try {
        if (db.prepare("SELECT 1 FROM imported WHERE map = ?").get(map) === undefined) {
          const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
          if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("not a JSON object");
          db.exec("BEGIN IMMEDIATE");
          try {
            const add = db.prepare("INSERT INTO kept (map, key, value) VALUES (?, ?, ?) ON CONFLICT (map, key) DO NOTHING");
            for (const [key, value] of Object.entries(raw)) moved += Number(add.run(map, key, JSON.stringify(value)).changes);
            db.prepare("INSERT INTO imported (map) VALUES (?)").run(map);
            db.exec("COMMIT");
          } catch (error) {
            db.exec("ROLLBACK");
            throw error;
          }
        }
        rmSync(file);
        removed++;
      } catch (error) {
        left++;
        log(`kept: old file ${file} stays: ${(error as Error).message}`);
      }
    }
    if (left === 0) {
      rmSync(old, { recursive: true, force: true });
      db.exec("DROP TABLE imported");
    }
    log(`kept: old JSON files: ${removed} removed, ${moved} entries moved, ${left} left`);
  } catch (error) {
    log(`kept: old JSON files not taken over, takeover failed: ${(error as Error).message}`);
  }
}
