// Off-machine backup of rhobot's data directory: once a day a tar.gz snapshot of the state (memory, conversation archive,
// transcripts, schedules, drive, ...) goes to a synced folder, so a dead disk costs at most a day. Secrets live in the
// keychain, not here; worktrees, releases and sandboxes are rebuilt from git and are left out.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Rebuildable or bulky entries of the data directory that the snapshot skips. */
export const BACKUP_EXCLUDES = ["releases", "self", "code", "agent-cwd", "annotator-cwd", "codex-cwd", "capture-api-bodies", "relay-deploy", "node_modules"];

/** Where snapshots go: RHOBOT_BACKUP_DIR, else an iCloud Drive folder when iCloud Drive exists, else nowhere. */
export const backupDestination = (env: NodeJS.ProcessEnv, home: string, exists: (path: string) => boolean = existsSync): string | undefined => {
  const explicit = env["RHOBOT_BACKUP_DIR"];
  if (explicit !== undefined && explicit !== "") return explicit;
  const icloud = join(home, "Library", "Mobile Documents", "com~apple~CloudDocs");
  return exists(icloud) ? join(icloud, "rhobot-backup") : undefined;
};

export type BackupState = { at: string; ok: boolean; file?: string; bytes?: number; error?: string; dest?: string };

const SNAPSHOT = /^rhobot-\d{4}-\d{2}-\d{2}\.tar\.gz$/;

/** The tar arguments for one snapshot of dataDir into file. */
export const tarArgs = (dataDir: string, file: string): string[] => [
  "-czf",
  file,
  ...BACKUP_EXCLUDES.flatMap((name) => [`--exclude=./${name}`, `--exclude=${name}`]),
  "--exclude=*.sock",
  "--exclude=*.tmp",
  "-C",
  dataDir,
  ".",
];

/** Snapshots beyond the newest keep, oldest first. */
export const prunable = (names: string[], keep: number): string[] => {
  const snapshots = names.filter((n) => SNAPSHOT.test(n)).sort();
  return snapshots.slice(0, Math.max(0, snapshots.length - keep));
};

const writeState = (dataDir: string, state: BackupState) => {
  const file = join(dataDir, "backup-state.json");
  writeFileSync(`${file}.tmp`, JSON.stringify(state, null, 2));
  renameSync(`${file}.tmp`, file);
};

/** One snapshot for today unless it already exists; prunes old ones and records the outcome in backup-state.json. */
export const runBackup = async (options: { dataDir: string; dest: string; keep: number; now?: Date }): Promise<BackupState> => {
  const { dataDir, dest, keep } = options;
  const day = (options.now ?? new Date()).toISOString().slice(0, 10);
  const name = `rhobot-${day}.tar.gz`;
  const target = join(dest, name);
  const at = new Date().toISOString();
  try {
    mkdirSync(dest, { recursive: true });
    if (existsSync(target)) return { at, ok: true, file: target, bytes: statSync(target).size, dest };
    const partial = `${target}.partial`;
    await run("tar", tarArgs(dataDir, partial), { timeout: 30 * 60_000, maxBuffer: 16 * 1024 * 1024 });
    renameSync(partial, target);
    for (const old of prunable(readdirSync(dest), keep)) rmSync(join(dest, old), { force: true });
    const state: BackupState = { at, ok: true, file: target, bytes: statSync(target).size, dest };
    writeState(dataDir, state);
    return state;
  } catch (error) {
    rmSync(`${target}.partial`, { force: true });
    const state: BackupState = { at, ok: false, dest, error: error instanceof Error ? error.message : String(error) };
    writeState(dataDir, state);
    return state;
  }
};

/** Runs a backup shortly after start and then every few hours (a day's snapshot is made once); returns a stop function. */
export const startBackups = (options: { dataDir: string; dest: string | undefined; keep?: number; log: (message: string) => void }): (() => void) => {
  const { dataDir, dest, log } = options;
  if (dest === undefined) {
    log("backup: no destination (set RHOBOT_BACKUP_DIR or enable iCloud Drive); data is not backed up off this machine");
    return () => {};
  }
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const state = await runBackup({ dataDir, dest, keep: options.keep ?? 7 });
      log(state.ok ? `backup: ${state.file} (${state.bytes} bytes)` : `backup failed: ${state.error}`);
    } finally {
      running = false;
    }
  };
  const first = setTimeout(() => void tick(), 10 * 60_000);
  const timer = setInterval(() => void tick(), 6 * 60 * 60_000);
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
};
