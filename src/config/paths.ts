import { accessSync, constants, existsSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { withUnquotedGitPaths } from "../git-env.ts";

export type PathInputs = {
  platform: NodeJS.Platform;
  home: string;
  env: Record<string, string | undefined>;
};

export type AppPaths = { configDir: string; dataDir: string };

/** Platform-standard locations: Application Support on macOS, XDG on Linux/others, %APPDATA% on Windows. */
export function resolvePaths({ platform, home, env }: PathInputs): AppPaths {
  if (platform === "darwin") {
    const dir = join(home, "Library", "Application Support", "rhobot");
    return { configDir: dir, dataDir: dir };
  }
  if (platform === "win32") {
    const dir = join(env["APPDATA"] || join(home, "AppData", "Roaming"), "rhobot");
    return { configDir: dir, dataDir: dir };
  }
  return {
    configDir: join(env["XDG_CONFIG_HOME"] || join(home, ".config"), "rhobot"),
    dataDir: join(env["XDG_DATA_HOME"] || join(home, ".local", "share"), "rhobot"),
  };
}

/** The one place that reads the live process environment: XDG_* and APPDATA are the platform's own convention. */
export function defaultPaths(): AppPaths {
  return resolvePaths({ platform: process.platform, home: homedir(), env: process.env });
}

/** How the supervisor launcher tells its core child what it is: internal wiring between two supervisor processes, not a setting. */
/** Backup target overrides: RHOBOT_BACKUP_DIR (a directory instead of R2) and RHOBOT_BACKUP_BUCKET (another R2 bucket). */
export function backupEnv(): { dir: string | undefined; bucket: string | undefined } {
  return { dir: process.env["RHOBOT_BACKUP_DIR"], bucket: process.env["RHOBOT_BACKUP_BUCKET"] };
}

/** Git children of this process list non-ASCII paths as written, not octal escapes (src/git-env.ts). */
export function unquoteGitPaths(): void {
  withUnquotedGitPaths(process.env);
}

export type SupervisorCoreEnv ={ core: boolean; repo: string | undefined; coreSha: string | undefined };

export function supervisorCoreEnv(): SupervisorCoreEnv {
  return { core: process.env["RHOBOT_SUPERVISOR_CORE"] === "1", repo: process.env["RHOBOT_REPO"], coreSha: process.env["RHOBOT_CORE_SHA"] };
}

/** The environment a user-installed CLI (ego-browser) runs with: this process's own plus ~/.local/bin, where such installers put commands. */
export function userCliEnv(): NodeJS.ProcessEnv {
  return { ...process.env, PATH: `${join(homedir(), ".local", "bin")}:${process.env["PATH"] ?? ""}` };
}

/** This process's PATH, then the package managers' bin dirs a background service's PATH may lack (git finds gpg there). */
export function packageBinPath(): string {
  return [process.env["PATH"] ?? "/usr/bin:/bin", join(homedir(), ".nix-profile", "bin"), `/etc/profiles/per-user/${userInfo().username}/bin`, "/run/current-system/sw/bin", "/opt/homebrew/bin", "/usr/local/bin"].join(":");
}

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

/** mise, the user's tool manager: a CLI rhobot needs (uv, python, …) comes from mise before any other install. */
export function miseBin(): string | undefined {
  return miseCandidates().find((p) => existsSync(p));
}

/** Where mise may be: its own installers' places, then every directory of packageBinPath (nix-darwin's per-user profile among them). */
export function miseCandidates(): string[] {
  const home = homedir();
  const candidates = [
    process.env["MISE_EXE"],
    join(home, ".local", "bin", "mise"),
    join(home, ".local", "share", "mise", "bin", "mise"),
    join(home, ".cargo", "bin", "mise"),
    "/opt/local/bin/mise",
    ...packageBinPath().split(":").filter(Boolean).map((d) => join(d, "mise")),
  ];
  return candidates.filter((p) => p !== undefined);
}

/** mise's shims directory: each shim runs the version the current directory's mise.toml pins. */
export function miseShimsDir(): string {
  return join(process.env["MISE_DATA_DIR"] ?? join(homedir(), ".local", "share", "mise"), "shims");
}

/** A mise shim for `tool` (~/.local/share/mise/shims/<tool>), present when mise installed it even if the mise binary itself is off the known paths. */
export function miseShim(tool: string): string | undefined {
  const p = join(miseShimsDir(), tool);
  return existsSync(p) ? p : undefined;
}

/** A CLI installed outside mise (its own installer): mise's shim, ~/.local/bin, ~/.<tool>/bin, Homebrew, then PATH. */
export function cliBin(tool: string): string | undefined {
  const home = homedir();
  const pathDirs = (process.env["PATH"] ?? "").split(":").filter(Boolean).map((d) => join(d, tool));
  const candidates = [miseShim(tool), join(home, ".local", "bin", tool), join(home, `.${tool}`, "bin", tool), `/opt/homebrew/bin/${tool}`, `/usr/local/bin/${tool}`, ...pathDirs];
  return candidates.find((p) => p !== undefined && existsSync(p));
}

/** argv prefix that runs `tool` through mise (`mise exec tool@version -- tool`; mise installs it on first use), or undefined without mise. */
export function miseExec(tool: string, version = "latest"): { cmd: string; args: string[] } | undefined {
  const mise = miseBin();
  return mise ? { cmd: mise, args: ["exec", `${tool}@${version}`, "--", tool] } : undefined;
}

/** The environment a supervisor core is spawned with: this process's own plus the launcher's wiring. */
/** The rhobot child's env; discordViaSupervisor tells it the supervisor holds the Discord gateway (src/supervisor/discord-gateway.ts). */
export function childSpawnEnv(discordViaSupervisor: boolean): NodeJS.ProcessEnv {
  return discordViaSupervisor ? { ...process.env, RHOBOT_DISCORD_GATEWAY: "supervisor" } : process.env;
}

/** Whether this child was told the supervisor holds the Discord gateway. */
export const discordViaSupervisor = (): boolean => process.env["RHOBOT_DISCORD_GATEWAY"] === "supervisor";

export function supervisorCoreSpawnEnv(repo: string, sha: string | undefined): NodeJS.ProcessEnv {
  return { ...process.env, RHOBOT_SUPERVISOR_CORE: "1", RHOBOT_REPO: repo, ...(sha === undefined ? {} : { RHOBOT_CORE_SHA: sha }) };
}
