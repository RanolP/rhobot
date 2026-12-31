// Off-machine backup of rhobot's data directory: once a day a tar.gz snapshot of the state (memory, conversation archive,
// transcripts, schedules, drive, ...) goes off this machine, so a dead disk costs at most a day. The default target is a
// Cloudflare R2 bucket on the relay's account, uploaded with the host's wrangler login; RHOBOT_BACKUP_DIR picks a
// directory (an external disk or NAS mount) instead. Secrets live in the keychain, not here; worktrees, releases and
// sandboxes are rebuilt from git and are left out.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { STORE_DB } from "../core/index.ts";
import { copyDatabase, STATE_DB } from "../durable/kept.ts";

const run = promisify(execFile);

/**
 * Rebuildable or bulky entries at the top of the data directory that the snapshot skips (backups is the local staging area,
 * karaoke the downloaded backing tracks, separated voices and finished videos).
 */
export const BACKUP_EXCLUDES = ["releases", "self", "code", "agent-cwd", "codex-cwd", "capture-api-bodies", "relay-deploy", "node_modules", "backups", "sent-files", "karaoke"];

/**
 * The databases of the data directory. They are written while tar reads, so a copy, <name>.snapshot, goes in instead; whoever
 * opens one in a restored directory gives it its name back.
 */
const DATABASES = [STATE_DB, STORE_DB];

/** wrangler refuses to upload a file over 300 MiB, so a larger snapshot goes up in parts of this size. */
const R2_PART_BYTES = 250 * 1024 * 1024;

/** The R2 bucket snapshots go to unless RHOBOT_BACKUP_BUCKET names another. */
export const DEFAULT_BUCKET = "rhobot-backup";
/** R2 drops snapshots older than this (a bucket lifecycle rule), so the bucket does not grow without end. */
export const R2_KEEP_DAYS = 14;
const EXPIRY_RULE = "expire-snapshots";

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

/**
 * The tar arguments for one snapshot of dataDir into file. The top entries are chosen here, not by --exclude: bsdtar matches
 * such a pattern at any depth, so a memory folder named like an excluded entry would be left out without a word.
 */
const tarArgs = (dataDir: string, file: string): string[] => {
  const skipped = new Set([...BACKUP_EXCLUDES, ...DATABASES.flatMap((db) => ["", "-wal", "-shm"].map((part) => `${db}${part}`))]);
  const entries = readdirSync(dataDir).filter((name) => !skipped.has(name) && !/\.(sock|tmp)$/.test(name));
  return ["-czf", file, "--exclude=node_modules","--exclude=*.sock", "--exclude=*.tmp", "-C", dataDir, ...entries.map((name) => `./${name}`)];
};

/**
 * Uploads the snapshot, in parts named <name>.<n>of<total> when it is over partBytes. To restore, join them in order:
 * `cat rhobot-<day>.tar.gz.*of* | tar -xzf -`.
 */
const uploadToR2 = async (wrangler: Wrangler, bucket: string, name: string, file: string, partBytes: number): Promise<void> => {
  if (statSync(file).size <= partBytes) {
    await wrangler(r2PutArgs(bucket, name, file), 30 * 60_000);
    return;
  }
  const dir = `${file}.parts`;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir);
  try {
    await run("split", ["-b", String(partBytes), file, join(dir, "part-")], { timeout: 30 * 60_000 });
    const parts = readdirSync(dir).sort();
    const width = String(parts.length).length;
    for (const [i, part] of parts.entries()) {
      await wrangler(r2PutArgs(bucket, `${name}.${String(i + 1).padStart(width, "0")}of${parts.length}`, join(dir, part)), 30 * 60_000);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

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
    // Looked up first: `add` appends without comparing names, so a second add fails like any other error.
    const rules = await wrangler(["r2", "bucket", "lifecycle", "list", bucket], 2 * 60_000);
    if (rules.includes(EXPIRY_RULE)) return undefined;
    await wrangler(["r2", "bucket", "lifecycle", "add", bucket, EXPIRY_RULE, "rhobot-", "--expire-days", String(R2_KEEP_DAYS), "--force"], 2 * 60_000);
    return undefined;
  } catch (error) {
    return `expiry rule on ${bucket} not confirmed: ${error instanceof Error ? error.message : String(error)}`;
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
  /** The largest file sent to R2 in one piece; the check gives a small one. */
  partBytes?: number;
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
    // Made anew on a retry too: the file a failed upload left behind may be the reason it failed.
    const partial = `${target}.partial`;
    // Only of those that are there: in a restored directory nobody has opened yet, the copy is all there is of one.
    const live = DATABASES.map((db) => join(dataDir, db)).filter((file) => existsSync(file));
    try {
      for (const file of live) copyDatabase(file, `${file}.snapshot`);
      await run("tar", tarArgs(dataDir, partial), { timeout: 30 * 60_000, maxBuffer: 16 * 1024 * 1024 });
    } finally {
      for (const file of live) rmSync(`${file}.snapshot`, { force: true });
    }
    renameSync(partial, target);
    const bytes = statSync(target).size;
    let warning: string | undefined;
    if (dest.kind === "r2") {
      if (options.wrangler === undefined) throw new Error("no wrangler to upload with");
      if (options.bucketReady?.done !== true) {
        warning = await ensureBucket(options.wrangler, dest.bucket);
        if (options.bucketReady !== undefined) options.bucketReady.done = true;
      }
      await uploadToR2(options.wrangler, dest.bucket, name, target, options.partBytes ?? R2_PART_BYTES);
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
