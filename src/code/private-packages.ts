import { randomBytes } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { miseExec } from "../config/paths.ts";
import type { Runner } from "../supervisor/releases.ts";

/**
 * A repo's own private packages on GitHub Packages, for a sandbox that holds no token: the host downloads them into the pnpm
 * store the task installs from, so the install finds them there and never asks the registry. The token stays on the host.
 * Only packages under the repo owner's scope are fetched: the task's agent can write the clone, so what the lockfile names
 * must not reach whatever else the token can read.
 */
const HOST = "npm.pkg.github.com";
const FETCH_TIMEOUT_MS = 5 * 60_000;

/** Whether .npmrc takes the repo owner's scope from GitHub Packages. */
export function usesPrivatePackages(repo: string, npmrc: string): boolean {
  const scope = `@${repo.split("/")[0]?.toLowerCase()}`;
  return npmrc.split("\n").some((line) => {
    const [key, value] = line.split("=", 2).map((s) => s.trim());
    return key?.toLowerCase() === `${scope}:registry` && value?.replace(/\/$/, "") === `https://${HOST}`;
  });
}

/** The owner's packages a pnpm lockfile pins, as name@version (the package keys of lockfile 6 and later, with or without the leading slash). */
export function pinnedPackages(repo: string, lockfile: string): string[] {
  const scope = `@${repo.split("/")[0]?.toLowerCase()}/`;
  const keys = [...lockfile.matchAll(/^ {2}'?\/?(@[\w.-]+\/[\w.-]+@\d[\w.+-]*)/gm)].map((m) => m[1] ?? "");
  return [...new Set(keys.filter((k) => k.startsWith(scope)))].sort();
}

export type PrivateFetch = { packages: string[]; error?: string };

/** Downloads the pinned packages into storeDir with the repo's own pnpm version. scratch: a directory sandboxed tasks cannot read; the token is in a file there while pnpm runs. */
export async function fetchPrivatePackages(input: {
  run: Runner;
  repo: string;
  packageJson: string;
  lockfile: string;
  storeDir: string;
  scratch: string;
  pnpm?: (version: string) => { cmd: string; args: string[] } | undefined;
}): Promise<PrivateFetch> {
  const packages = pinnedPackages(input.repo, input.lockfile);
  if (packages.length === 0) return { packages };
  const version = input.packageJson.match(/"packageManager"\s*:\s*"pnpm@(\d+\.\d+\.\d+)/)?.[1];
  if (version === undefined) return { packages, error: "package.json pins no pnpm version, so the store's format is unknown" };
  const pnpm = (input.pnpm ?? ((v) => miseExec("pnpm", v)))(version);
  if (pnpm === undefined) return { packages, error: "mise is not installed on the host" };
  const login = await input.run("gh", ["auth", "token"], input.storeDir);
  const token = login.code === 0 ? login.output.match(/^(?:gh[a-z]_|github_pat_)\w+$/m)?.[0] : undefined;
  if (token === undefined) return { packages, error: "gh has no login on the host" };
  const scope = `@${input.repo.split("/")[0]?.toLowerCase()}`;
  const dir = join(input.scratch, `npm-${randomBytes(4).toString("hex")}`);
  let timer: NodeJS.Timeout | undefined;
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(join(dir, "package.json"), '{"private":true}\n');
    await writeFile(join(dir, ".npmrc"), `${scope}:registry=https://${HOST}/\n//${HOST}/:_authToken=${token}\n`, { mode: 0o600 });
    const late = new Promise<{ code: null; output: string }>((done) => {
      timer = setTimeout(() => done({ code: null, output: "no answer for 5 minutes" }), FETCH_TIMEOUT_MS);
    });
    const r = await Promise.race([input.run(pnpm.cmd, [...pnpm.args, "store", "add", "--store-dir", input.storeDir, ...packages], dir), late]);
    if (r.code === 0) return { packages };
    const said = r.output.replaceAll(token, "[token]").trim().slice(-600);
    // GitHub answers 401 or 403 to a login without the packages permission, which gh's default login lacks.
    const refused = /(?<!\d)40[13](?!\d)/.test(said) ? "GitHub refused the host's login; it needs the read:packages permission (gh auth refresh -h github.com -s read:packages). " : "";
    return { packages, error: `${refused}pnpm said: ${said}` };
  } finally {
    clearTimeout(timer);
    await rm(dir, { recursive: true, force: true });
  }
}

/** What the task's agent is told about them. */
export function privatePackagesNote(fetched: PrivateFetch): string {
  if (fetched.packages.length === 0) return "";
  const names = fetched.packages.join(", ");
  return fetched.error === undefined
    ? `[private packages] rhobot already put these in this task's pnpm store: ${names}. The sandbox has no token for ${HOST}, and needs none: pnpm install --frozen-lockfile finds them in the store. If node_modules is left from an earlier install, remove it first. Versions other than these cannot be downloaded here.`
    : `[private packages] ${names} could not be downloaded for you, and the sandbox has no token for ${HOST}, so a full install will fail with 401. Do what can be done without them and put this cause in the report: ${fetched.error}`;
}
