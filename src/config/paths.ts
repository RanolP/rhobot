import { homedir } from "node:os";
import { join } from "node:path";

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
export type SupervisorCoreEnv = { core: boolean; repo: string | undefined; coreSha: string | undefined };

export function supervisorCoreEnv(): SupervisorCoreEnv {
  return { core: process.env["RHOBOT_SUPERVISOR_CORE"] === "1", repo: process.env["RHOBOT_REPO"], coreSha: process.env["RHOBOT_CORE_SHA"] };
}

/** The environment a supervisor core is spawned with: this process's own plus the launcher's wiring. */
export function supervisorCoreSpawnEnv(repo: string, sha: string | undefined): NodeJS.ProcessEnv {
  return { ...process.env, RHOBOT_SUPERVISOR_CORE: "1", RHOBOT_REPO: repo, ...(sha === undefined ? {} : { RHOBOT_CORE_SHA: sha }) };
}
