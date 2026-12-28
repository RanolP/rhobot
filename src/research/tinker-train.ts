/**
 * LoRA training on Tinker's free Inkling 2 Mini, which only the Python SDK can do: a job is a directory under <dataDir>/tinker-jobs holding the rows, the
 * config and the log, and a detached `uv run` of scripts/tinker/sft_classify.py that trains on the train split, then samples the test split from the base
 * model and the trained adapter and writes result.json. Detached so a restart of rhobot does not kill a run; status reads the directory.
 * Docs: https://tinker-docs.thinkingmachines.ai/tinker/quickstart/index.md
 */
import { spawn } from "node:child_process";
import { existsSync, openSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultPaths } from "../config/paths.ts";
import { miseExec, miseShim, userCliEnv } from "../config/commands.ts";
import { TINKER_FREE_MODEL } from "./tinker.ts";

export type LabelRow = { title: string; feed?: string; label: number; split: "train" | "test"; source?: string; reason?: string; line?: string; synthetic?: boolean; link?: string };

/**
 * The rows of ```jsonl fences in dataset notes. defaults fill omitted fields (the notes say e.g. source=teacher, split=train); a row without a title or an
 * integer label is skipped and counted, so a typo does not silently shrink the set.
 */
export function rowsFromNotes(texts: string[], defaults: Partial<LabelRow> = {}): { rows: LabelRow[]; skipped: number } {
  const rows: LabelRow[] = [];
  let skipped = 0;
  for (const text of texts) {
    for (const fence of text.matchAll(/```jsonl\n([\s\S]*?)```/g)) {
      for (const line of (fence[1] ?? "").split("\n")) {
        if (line.trim() === "") continue;
        let o: Record<string, unknown>;
        try {
          o = JSON.parse(line) as Record<string, unknown>;
        } catch {
          skipped++;
          continue;
        }
        const row = { split: "train", ...defaults, ...o } as LabelRow;
        if (typeof row.title !== "string" || !Number.isInteger(row.label) || (row.split !== "train" && row.split !== "test")) skipped++;
        else rows.push(row);
      }
    }
  }
  return { rows, skipped };
}

export type TrainArgs = { notes: string[]; system: string; name: string; epochs?: number; learning_rate?: number; rank?: number; batch_size?: number; compare?: string; drop_reasons?: string[]; defaults?: Partial<LabelRow> };

const jobsDir = () => join(defaultPaths().dataDir, "tinker-jobs");
const SCRIPT = fileURLToPath(new URL("../../scripts/tinker/sft_classify.py", import.meta.url));

/** uv where installers put it, only when mise is missing (mise comes first); the server process's PATH is not a login shell's. */
function findUv(): string | undefined {
  for (const p of [join(homedir(), ".local", "bin", "uv"), join(homedir(), ".cargo", "bin", "uv"), "/opt/homebrew/bin/uv", "/usr/local/bin/uv"]) if (existsSync(p)) return p;
  return undefined;
}

export async function startTrain(memoryRoot: string, key: string | undefined, args: TrainArgs): Promise<Record<string, unknown>> {
  if (!key?.trim()) throw new Error('Tinker API key is not stored: ask for it with secret_request name "tinker-api-key"');
  const viaMise = miseExec("uv");
  const bare = viaMise ? undefined : (miseShim("uv") ?? findUv());
  if (!viaMise && !bare) throw new Error("neither mise nor uv found (mise in ~/.local/bin, /opt/homebrew/bin, /usr/local/bin): ask the user to install mise");
  const uv = viaMise ?? { cmd: bare!, args: [] };
  const texts: string[] = [];
  for (const p of args.notes) {
    const full = normalize(join(memoryRoot, p));
    if (!full.startsWith(normalize(memoryRoot))) throw new Error(`note path leaves memory: ${p}`);
    texts.push(await readFile(full, "utf8"));
  }
  const drop = new Set(args.drop_reasons ?? []);
  const { rows: all, skipped } = rowsFromNotes(texts, args.defaults);
  const rows = all.filter((r) => !(r.reason !== undefined && drop.has(r.reason)));
  const train = rows.filter((r) => r.split === "train").length;
  const test = rows.length - train;
  if (train === 0 || test === 0) throw new Error(`need both splits: train ${train}, test ${test}`);
  const id = `${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "")}-${args.name.replace(/[^\w-]/g, "").slice(0, 40) || "run"}`;
  const dir = join(jobsDir(), id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "data.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const config = { base_model: TINKER_FREE_MODEL, name: id, system: args.system, epochs: args.epochs ?? 3, learning_rate: args.learning_rate ?? 2e-4, rank: args.rank ?? 16, batch_size: args.batch_size ?? 32, ...(args.compare === undefined ? {} : { compare: args.compare }) };
  await writeFile(join(dir, "config.json"), JSON.stringify(config, null, 2));
  const log = openSync(join(dir, "log.txt"), "a");
  const child = spawn(uv.cmd, [...uv.args, "run", "--no-project", "--python", "3.12", "--with", "tinker", "--with", "tml-renderers", "--with", "torch>=2.11", "python", SCRIPT, dir], {
    cwd: dir,
    detached: true,
    stdio: ["ignore", log, log],
    env: { ...userCliEnv(), TINKER_API_KEY: key.trim() },
  });
  child.unref();
  await writeFile(join(dir, "pid"), String(child.pid ?? ""));
  return { id, rows: rows.length, train, test, skipped, dropped: all.length - rows.length, config: { ...config, system: `${config.system.slice(0, 80)}…` } };
}

const running = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** One job's state (result.json when done, else the log tail), or the latest jobs when no id. */
export async function trainStatus(id?: string): Promise<unknown> {
  if (id === undefined) {
    const ids = existsSync(jobsDir()) ? (await readdir(jobsDir())).sort().slice(-10) : [];
    return { jobs: await Promise.all(ids.map(async (j) => ({ id: j, done: existsSync(join(jobsDir(), j, "result.json")) }))) };
  }
  const dir = join(jobsDir(), id.replace(/[^\w-]/g, ""));
  if (!existsSync(dir)) throw new Error(`no job ${id}`);
  const log = existsSync(join(dir, "log.txt")) ? (await readFile(join(dir, "log.txt"), "utf8")).split("\n").slice(-40).join("\n") : "";
  if (existsSync(join(dir, "result.json"))) return { id, state: "done", result: JSON.parse(await readFile(join(dir, "result.json"), "utf8")) as unknown, logTail: log.slice(-3000) };
  const pid = Number(existsSync(join(dir, "pid")) ? await readFile(join(dir, "pid"), "utf8") : NaN);
  return { id, state: Number.isFinite(pid) && running(pid) ? "running" : "exited without result", logTail: log.slice(-6000) };
}
