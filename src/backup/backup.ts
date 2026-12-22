// Off-machine backup of rhobot's data directory: once a day a tar.gz snapshot of the state (memory, conversation archive,
// transcripts, schedules, drive, ...) goes off this machine, so a dead disk costs at most a day. The default target is a
// Cloudflare R2 bucket on the relay's account, uploaded with the host's wrangler login; RHOBOT_BACKUP_DIR picks a
// directory (an external disk or NAS mount) instead. Secrets live in the keychain, not here; worktrees, releases and
// sandboxes are rebuilt from git and are left out.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { copyDatabase, STATE_DB } from "../durable/kept.ts";

const run = promisify(execFile);

/** Rebuildable or bulky entries of the data directory that the snapshot skips (backups is the local staging area). */
export const BACKUP_EXCLUDES = ["releases", "self", "code", "agent-cwd", "annotator-cwd", "codex-cwd", "capture-api-bodies", "relay-deploy", "node_modules", "backups"];

/** The R2 bucket snapshots go to unless RHOBOT_BACKUP_BUCKET names another. */
export const DEFAULT_BUCKET = "rhobot-backup";
/** R2 drops snapshots older than this (a bucket lifecycle rule), so the bucket does not grow without end. */
export const R2_KEEP_DAYS = 14;

export type BackupDest = { kind: "dir"; path: string } | { kind: "r2"; bucket: string };

/** Where snapshots go: RHOBOT_BACKUP_DIR, else the relay's R2 account when the relay is set up, else nowhere. */
export const backupDestination = (env: { dir: string | undefined; bucket: string | undefined }, relayConfigured: boolean): BackupDest | undefined => {
  const { dir, bucket } = env;
  if (dir !== undefined && dir !== "") return { kind: "dir", path: dir };
  if (!relayConfigured) return undefined;
  return { kind: "r2", bucket: bucket !== undefined && bucket !== "" ? bucket : DEFAULT_BUCKET };
};

const describe = (dest: BackupDest) => (dest.kind === "dir" ? dest.path : `r2://${dest.bucket}`);

export type BackupState = { at: string; ok: boolean; name?: string; bytes?: number; error?: string; dest?: string };

const SNAPSHOT = /^rhobot-\d{4}-\d{2}-\d{2}\.tar\.gz$/;

/** The tar arguments for one snapshot of dataDir into file. */
export const tarArgs = (dataDir: string, file: string): string[] => [
  "-czf",
  file,
  ...BACKUP_EXCLUDES.flatMap((name) => [`--exclude=./${name}`, `--exclude=${name}`]),
  // The live database is written while tar reads; its .snapshot copy goes in instead.
  ...["", "-wal", "-shm"].map((part) => `--exclude=./${STATE_DB}${part}`),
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

/** The wrangler arguments that upload file to bucket under name. */
export const r2PutArgs = (bucket: string, name: string, file: string): string[] => ["r2", "object", "put", `${bucket}/${name}`, "--file", file, "--remote"];

const stateFile = (dataDir: string) => join(dataDir, "backup-state.json");

const readState = (dataDir: string): BackupState | undefined => {
  try {
    return JSON.parse(readFileSync(stateFile(dataDir), "utf8")) as BackupState;
  } catch {
    return undefined;
  }
};

const writeState = (dataDir: string, state: BackupState) => {
  const file = stateFile(dataDir);
  writeFileSync(`${file}.tmp`, JSON.stringify(state, null, 2));
  renameSync(`${file}.tmp`, file);
};

export type Wrangler = (args: string[], timeoutMs: number) => Promise<string>;

/**
 * Creates the bucket and its expiry rule once; an existing bucket or rule is fine. A failed expiry rule does not block
 * the upload (a growing bucket beats no backup) and comes back as a warning.
 */
const ensureBucket = async (wrangler: Wrangler, bucket: string): Promise<string | undefined> => {
  try {
    await wrangler(["r2", "bucket", "create", bucket], 2 * 60_000);
  } catch (error) {
    // The error message keeps only wrangler's last lines (a log-file footer), so match the full output too.
    if (!/already exists|already own/i.test(`${String(error)} ${(error as { output?: unknown }).output ?? ""}`)) throw error;
  }
  try {
    await wrangler(["r2", "bucket", "lifecycle", "add", bucket, "expire-snapshots", "rhobot-", "--expire-days", String(R2_KEEP_DAYS), "--force"], 2 * 60_000);
    return undefined;
  } catch (error) {
    return /already exists|duplicate/i.test(`${String(error)} ${(error as { output?: unknown }).output ?? ""}`) ? undefined : `no expiry rule on ${bucket}: ${error instanceof Error ? error.message : String(error)}`;
  }
};

/**
 * Today's snapshot unless it was already made: tar into a staging directory, then copy it to a directory destination
 * or upload it to R2. Records the outcome in backup-state.json and never throws.
 */
export const runBackup = async (options: {
  dataDir: string;
  dest: BackupDest;
  keep: number;
  wrangler?: Wrangler;
  bucketReady?: { done: boolean };
  now?: Date;
}): Promise<BackupState & { skipped?: boolean }> => {
  const { dataDir, dest, keep } = options;
  const day = (options.now ?? new Date()).toISOString().slice(0, 10);
  const name = `rhobot-${day}.tar.gz`;
  const at = new Date().toISOString();
  const where = describe(dest);
  const last = readState(dataDir);
  if (last?.ok === true && last.name === name && last.dest === where) return { ...last, skipped: true };
  const staging = dest.kind === "dir" ? dest.path : join(dataDir, "backups");
  const target = join(staging, name);
  try {
    mkdirSync(staging, { recursive: true });
    if (!existsSync(target)) {
      const partial = `${target}.partial`;
      const db = join(dataDir, STATE_DB);
      if (existsSync(db)) copyDatabase(db, `${db}.snapshot`);
      try {
        await run("tar", tarArgs(dataDir, partial), { timeout: 30 * 60_000, maxBuffer: 16 * 1024 * 1024 });
      } finally {
        rmSync(`${db}.snapshot`, { force: true });
      }
      renameSync(partial, target);
    }
    const bytes = statSync(target).size;
    let warning: string | undefined;
    if (dest.kind === "r2") {
      if (options.wrangler === undefined) throw new Error("no wrangler to upload with");
      if (options.bucketReady?.done !== true) {
        warning = await ensureBucket(options.wrangler, dest.bucket);
        if (options.bucketReady !== undefined) options.bucketReady.done = true;
      }
      await options.wrangler(r2PutArgs(dest.bucket, name, target), 30 * 60_000);
    }
    // R2 expires its own copies; locally keep a couple for a quick restore, or keep many when the directory is the backup.
    for (const old of prunable(readdirSync(staging), dest.kind === "dir" ? keep : 2)) rmSync(join(staging, old), { force: true });
    const state: BackupState = { at, ok: true, name, bytes, dest: where, ...(warning !== undefined ? { error: warning } : {}) };
    writeState(dataDir, state);
    return state;
  } catch (error) {
    rmSync(`${target}.partial`, { force: true });
    const state: BackupState = { at, ok: false, name, dest: where, error: error instanceof Error ? error.message : String(error) };
    writeState(dataDir, state);
    return state;
  }
};

/** Runs a backup shortly after start and then every few hours (a day's snapshot is made once); returns a stop function. */
export const startBackups = (options: {
  dataDir: string;
  /** Resolved at each run, so a relay set up later starts the backups without a restart. */
  dest: () => Promise<BackupDest | undefined>;
  wrangler?: Wrangler;
  keep?: number;
  log: (message: string) => void;
  /**
   * Told once when backups start failing and once when they recover, not on every retry: a backup that fails only into
   * the process log is a safety net the user trusts but that has silently stopped.
   */
  notify?: (change: { kind: "failed" | "recovered"; state: BackupState }) => void;
}): (() => void) => {
  const { dataDir, log } = options;
  const bucketReady = { done: false };
  let running = false;
  let warned = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const dest = await options.dest();
      if (dest === undefined) {
        if (!warned) log("backup: no destination (set up the relay for R2, or set RHOBOT_BACKUP_DIR); data is not backed up off this machine");
        warned = true;
        return;
      }
      const before = readState(dataDir);
      const state = await runBackup({ dataDir, dest, keep: options.keep ?? 7, wrangler: options.wrangler, bucketReady });
      if (state.skipped !== true) {
        log(state.ok ? `backup: ${state.name} -> ${state.dest} (${state.bytes} bytes)${state.error !== undefined ? `; warning: ${state.error}` : ""}` : `backup failed (${state.dest}): ${state.error}`);
        if (!state.ok && before?.ok !== false) options.notify?.({ kind: "failed", state });
        if (state.ok && before?.ok === false) options.notify?.({ kind: "recovered", state });
      }
    } catch (error) {
      log(`backup failed: ${error instanceof Error ? error.message : String(error)}`);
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
