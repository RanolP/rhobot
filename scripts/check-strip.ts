// TypeScript sources without their types, kept by content beside what node compiled: node does that only for modules it loads
// itself. The first source a process strips costs it 0.2 s of CPU, node's stripper being WebAssembly it has to load. So
// check-runner.ts, which has loaded it for its own files, strips what was edited, before the processes it starts ask
// (check-trace.ts): each of eight doing it for the same edited file was most of a check's time (2026-12).
import { createHash } from "node:crypto";
import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";

// As they are now: check-trace.ts replaces them by ones that write down what a check reads.
const { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } = fs;

const keptIn = (compiled: string, text: string) => join(compiled, `stripped-${process.version}`, createHash("sha1").update(text).digest("hex"));

function keep(compiled: string, file: string, text: string): string {
  const source = stripTypeScriptTypes(text);
  mkdirSync(join(compiled, `stripped-${process.version}`), { recursive: true });
  writeFileSync(`${file}.${process.pid}`, source);
  renameSync(`${file}.${process.pid}`, file); // another process never reads half of it
  return source;
}

/** compiled: NODE_COMPILE_CACHE; without one nothing is kept. */
export function stripped(text: string, compiled: string | undefined): string {
  if (compiled === undefined) return stripTypeScriptTypes(text);
  const file = keptIn(compiled, text);
  try {
    return readFileSync(file, "utf8");
  } catch {
    return keep(compiled, file, text);
  }
}

/** Strips those of the files that nobody did yet. */
export function stripAhead(files: readonly string[], compiled: string): void {
  for (const path of files) {
    if (!path.endsWith(".ts")) continue;
    try {
      const text = readFileSync(path, "utf8");
      const file = keptIn(compiled, text);
      if (!existsSync(file)) keep(compiled, file, text);
    } catch {
      // gone, or not TypeScript that can be stripped: the check that loads it says so
    }
  }
}
