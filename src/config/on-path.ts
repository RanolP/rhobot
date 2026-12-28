import { accessSync, constants, existsSync, statSync } from "node:fs";
import { join } from "node:path";

const found = new Map<string, string>();

const runs = (file: string): boolean => {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

/**
 * Where PATH finds a command, for spawn: given a bare name the system tries every directory of PATH on each start, and with a
 * tool manager's many directories ahead of git's that was two thirds of what a git process costs. The name itself when it is
 * nowhere, so that spawn reports it missing.
 */
export function onPath(name: string): string {
  if (name.includes("/")) return name;
  const path = process.env["PATH"] ?? "";
  const key = `${name}\0${path}`;
  const known = found.get(key);
  if (known !== undefined && existsSync(known)) return known;
  const file = path.split(":").filter(Boolean).map((dir) => join(dir, name)).find(runs);
  if (file === undefined) return name;
  found.set(key, file);
  return file;
}
