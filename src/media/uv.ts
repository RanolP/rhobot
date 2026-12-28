/** Runs the Python scripts beside this file with packages at pinned versions from uv: isolated, and without this process's environment. */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cliBin, miseExec, userCliEnv } from "../config/commands.ts";

export type Ran = { ok: boolean; out: string; err: string };
export const exec = (cmd: string, args: string[], cwd: string, timeout: number, env?: NodeJS.ProcessEnv): Promise<Ran> =>
  new Promise((resolve) => execFile(cmd, args, { cwd, timeout, maxBuffer: 10_000_000, ...(env === undefined ? {} : { env }) }, (e, out, err) => resolve({ ok: e === null, out: String(out), err: String(err) || (e?.message ?? "") })));

/** Runs a script on a job dir. uv answers from its cache; only when that lacks something does it go to the network. */
export async function uvRun(dir: string, script: string, packages: readonly string[], limitMs: number): Promise<Ran> {
  const bare = cliBin("uv");
  const uv = miseExec("uv") ?? (bare === undefined ? undefined : { cmd: bare, args: [] });
  if (uv === undefined) throw new Error("Neither mise nor uv was found, so the measuring scripts cannot run.");
  const env = Object.fromEntries(Object.entries(userCliEnv()).filter(([k]) => /^(PATH|HOME|USER|TMPDIR|LANG|SSL_CERT_FILE|(MISE|UV|XDG)_\w+|https?_proxy)$/i.test(k)));
  const run = (offline: boolean) => exec(uv.cmd, [...uv.args, "run", "--no-project", "--no-config", ...(offline ? ["--offline"] : []), "--python", "3.12", ...packages.flatMap((p) => ["--with", p]), "python", "-I", fileURLToPath(new URL(script, import.meta.url)), dir], dir, offline ? limitMs : limitMs + 180_000, env);
  const started = join(dir, "started");
  await rm(started, { force: true });
  let ran = await run(true);
  if (!existsSync(started)) ran = await run(false);
  if (!existsSync(started)) throw new Error(`uv could not prepare Python with ${packages.join(", ")}: ${ran.err.trim().slice(-600)}`);
  return ran;
}
