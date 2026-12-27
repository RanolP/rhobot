import { existsSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

/** The processes a release runs, each from its own entrypoint: the main one, and the web one that serves the panel's pages. */
export const MAIN_ENTRY = "src/main.ts";
export const WEB_ENTRY = "src/panel/web.ts";
/** The browser app the web process bundles at run time, so no import of web.ts names it. */
const APP_ENTRY = "src/panel/app/main.tsx";
/** What the main process imports only as its own fallback copy of the pages: while a web process serves, a stale one is never seen. */
const FALLBACK_PAGES = "src/panel/pages.ts";

/** Paths no running process reads: they need no process replaced. */
const INERT = /^(?:scripts\/checks\/|docs\/|[^/]+\.md$|config\/prompt-budget\.json$)/;
/** Prompts the main process reads at the time of use from the release it is told of, given that its code has PROMPTS_READER. */
const PROMPT = /^config\/(?:[^/]+\/)?[^/]+\.md$/;
const PROMPTS_READER = "src/config/prompts.ts";

/** Repo-relative files that entry runs, as esbuild resolves them (type-only imports left out); stop is not followed. */
export async function filesOf(root: string, entries: readonly string[], stop?: string): Promise<Set<string>> {
  const { build } = await import("esbuild");
  const dir = realpathSync(root); // esbuild reports real paths
  const result = await build({
    absWorkingDir: dir,
    entryPoints: [...entries],
    outdir: "out",
    bundle: true,
    write: false,
    metafile: true,
    format: "esm",
    platform: "node",
    target: "esnext",
    jsx: "preserve",
    packages: "external",
    logLevel: "silent",
    plugins: [
      {
        name: "stop",
        setup(b) {
          b.onResolve({ filter: /^\./ }, (args) => (stop !== undefined && relative(dir, resolve(dirname(args.importer), args.path)) === stop ? { path: args.path, external: true } : undefined));
        },
      },
    ],
  });
  return new Set(Object.keys(result.metafile.inputs));
}

/** The files either release runs in the web process, and those it runs in the main one. Bundles the sources four times over. */
export async function unitFiles(oldDir: string, newDir: string): Promise<{ web: Set<string>; main: Set<string> }> {
  const union = async (entries: readonly string[], stop?: string) => new Set((await Promise.all([...new Set([oldDir, newDir])].map((dir) => filesOf(dir, entries, stop)))).flatMap((files) => [...files]));
  const [web, main] = await Promise.all([union([WEB_ENTRY, APP_ENTRY]), union([MAIN_ENTRY], FALLBACK_PAGES)]);
  return { web, main };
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
  const { web, main } = await files(oldDir, newDir);
  return live.every((file) => web.has(file) && !main.has(file)) ? "web" : "all";
}
