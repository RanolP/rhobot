import { lstatSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

/** True when path (absolute, or relative to dir) stays inside dir. */
export function insideDir(dir: string, path: string): boolean {
  const rel = relative(dir, resolve(dir, path));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** False also when nothing is there. */
export const isLink = (path: string): boolean => {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
};
