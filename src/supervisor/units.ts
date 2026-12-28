import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** The processes a release runs, each from its own entrypoint: the main one, and the web one that serves the panel's pages. */
export const MAIN_ENTRY = "src/main.ts";
export const WEB_ENTRY = "src/panel/web.ts";
/** The browser app the web process bundles at run time, so no import of web.ts names it. */
const APP_ENTRY = "src/panel/app/main.tsx";
/** What the main process imports only as its own fallback copy of the pages: while a web process serves, a stale one is never seen. */
const FALLBACK_PAGES = "src/panel/pages.ts";

/** Paths no running process reads: they need no process replaced. */
const INERT = /^(?:scripts\/checks\/|src\/.+\.check\.ts$|docs\/|[^/]+\.md$|config\/prompt-budget\.json$)/;
/** Prompts the main process reads at the time of use from the release it is told of, given that its code has PROMPTS_READER. */
const PROMPT = /^config\/(?:[^/]+\/)?[^/]+\.md$/;
const PROMPTS_READER = "src/config/prompts.ts";

/**
 * The files beside it a module loads, now or later (await import). tsconfig's verbatimModuleSyntax makes the text say it: only
 * `import type` and `export type` are dropped. One named in a comment, or in a type (typeof import("./x.ts")), counts too: that
 * replaces a process too many, never one too few.
 */
export function importsOf(text: string): string[] {
  const found: string[] = [];
  for (const [, names = "", from = ""] of text.matchAll(/^[ \t]*(?:import|export)\b([\w$\s{},*]*?)\bfrom\s*["'](\.[^"']+)["']/gm)) if (!/^\s*type\s+(?!from\b|,)/.test(names)) found.push(from);
  for (const [, from = ""] of text.matchAll(/\bimport\s*\(?\s*["'](\.[^"']+)["']/g)) found.push(from);
  return found;
}

/** Repo-relative files that the entries run; stop is not followed. */
export function filesOf(root: string, entries: readonly string[], stop?: string): Set<string> {
  const files = new Set(entries);
  for (const file of files) {
    if (!/\.[jt]sx?$/.test(file)) continue;
    for (const from of importsOf(readFileSync(join(root, file), "utf8"))) {
      const next = join(dirname(file), from);
      if (next !== stop && existsSync(join(root, next))) files.add(next);
    }
  }
  return files;
}

/** The files either release runs in the web process, and those it runs in the main one. */
export function unitFiles(oldDir: string, newDir: string): { web: Set<string>; main: Set<string> } {
  const union = (entries: readonly string[], stop?: string) => new Set([...new Set([oldDir, newDir])].flatMap((dir) => [...filesOf(dir, entries, stop)]));
  return { web: union([WEB_ENTRY, APP_ENTRY]), main: union([MAIN_ENTRY], FALLBACK_PAGES) };
}

/**
 * Which processes a deploy must replace, from the files that differ between two releases: "web" when every one of them is
 * run by the web process alone, by none, or is a prompt the main process picks up without a restart; else "all". Both
 * releases are read, so a removed file counts too. Anything the import graph does not know (package.json, the supervisor's
 * own files) means "all".
 */
export async function unitsChanged(oldDir: string, newDir: string, changed: readonly string[], files = unitFiles): Promise<"web" | "all"> {
  const rereads = [oldDir, newDir].every((dir) => existsSync(join(dir, PROMPTS_READER)));
  const live = changed.filter((file) => !INERT.test(file) && !(rereads && PROMPT.test(file)));
  if (changed.length === 0) return "all";
  if (![oldDir, newDir].every((dir) => existsSync(join(dir, WEB_ENTRY)))) return "all";
  if (live.length === 0) return "web";
  const { web, main } = files(oldDir, newDir);
  return live.every((file) => web.has(file) && !main.has(file)) ? "web" : "all";
}
