import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

/**
 * The panel's Solid app (src/panel/app) bundled for the browser, built once on first request and kept in memory: esbuild
 * strips the TypeScript, Solid's compiler turns the JSX into DOM code, esbuild bundles it with solid-js. A failed build is
 * not cached, so a fix in place is picked up by the next request.
 */
let cached: Promise<string> | undefined;

export function appBundle(): Promise<string> {
  cached ??= build().catch((error: unknown) => {
    cached = undefined;
    throw error;
  });
  return cached;
}

/** A short hash of what the browser loads (the page and the bundle): a page holding another one is out of date and reloads. */
export async function appBuildId(page: string): Promise<string> {
  const { createHash } = await import("node:crypto");
  return createHash("sha1").update(page).update(await appBundle()).digest("hex").slice(0, 12);
}

async function build(): Promise<string> {
  const esbuild = await import("esbuild");
  const solid = createRequire(import.meta.url)("@solidjs/compiler") as typeof import("@solidjs/compiler");
  const result = await esbuild.build({
    entryPoints: [fileURLToPath(new URL("./app/main.tsx", import.meta.url))],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    target: "es2022",
    minify: true,
    legalComments: "none",
    logLevel: "silent",
    plugins: [
      {
        name: "solid-jsx",
        setup(b) {
          b.onLoad({ filter: /\.tsx$/ }, async (args) => {
            const source = await readFile(args.path, "utf8");
            const js = await esbuild.transform(source, { loader: "tsx", jsx: "preserve", sourcefile: args.path, target: "esnext" });
            const out = solid.transform(js.code, { filename: args.path.replace(/\.tsx$/, ".jsx"), generate: "dom", moduleName: "@solidjs/web" });
            return { contents: out.code, loader: "js" };
          });
        },
      },
    ],
  });
  const file = result.outputFiles[0];
  if (!file) throw new Error("the panel app bundle came out empty");
  return file.text;
}
