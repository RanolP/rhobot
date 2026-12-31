import { spawn } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { childSpawnEnv, defaultPaths, supervisorCoreEnv, supervisorCoreSpawnEnv } from "../config/paths.ts";
import { loadSettings } from "../config/settings.ts";
import { prepareRelease, publishGood, releaseDir, releaseLog } from "./releases.ts";
import { onPath } from "../config/on-path.ts";
import { runCommand, type Runner } from "./run.ts";
import { accountLimit, listProcesses, underLimit, watchRunaways } from "./runaway.ts";
import { readState, recordNotice, writeOutcome } from "./state.ts";
import { startProxy } from "./proxy.ts";
import { keyringStore } from "../config/secrets.ts";
import { startDiscordGateway } from "./discord-gateway.ts";
import type { DiscordLine } from "./discord-line.ts";
import { Supervisor, type Child, type ChildMessage } from "./supervisor.ts";
import { MAIN_ENTRY, WEB_ENTRY } from "./units.ts";

// launchd runs this from the repo; the code it runs lives in <dataDir>/releases/<sha>, so an edit to the repo never
// changes the running process until a deploy request switches to it.
//
// The supervisor deploys itself too: run by launchd (no RHOBOT_SUPERVISOR_CORE), this file is only a launcher that runs the
// supervisor core from the good release and starts it again from the new good release whenever the core exits with
// RELOAD (it does so after a deploy that changed its own code). A core from a release that dies at once falls back to the
// repo's own core, so a broken supervisor change cannot take the service down.
const RELOAD = 75;
const { configDir, dataDir } = defaultPaths();
const log = (message: string) => console.error(`${new Date().toISOString()} ${message}`);
const logLine = log;
/**
 * A supervisor problem the user must hear about: a deploy.failed outcome without a thread, which the running rhobot turns
 * into a new web chat thread (src/supervisor/deploy-route.ts). The log line alone went unread for two days (2026-12-07).
 */
const notify = (sha: string, stage: string, reason: string) => {
  try {
    writeOutcome(dataDir, { result: "failed", sha, stage, reason });
  } catch (error) {
    log(`supervisor: could not queue the ${stage} notice: ${error instanceof Error ? error.message : String(error)}`);
  }
};
const coreEnv = supervisorCoreEnv();
if (!coreEnv.core) await launcher();
const repo = coreEnv.repo ?? fileURLToPath(new URL("../..", import.meta.url));
const coreSha = coreEnv.coreSha;
const settings = await loadSettings({ configDir, defaultsDir: `${repo}config` });

/** Keeps only messages of a known shape: anything else a child prints over IPC is dropped. */
const parseChildMessage = (value: unknown): ChildMessage | undefined => {
  if (typeof value !== "object" || value === null || !("type" in value)) return undefined;
  if (value.type === "standby" || value.type === "drained") return { type: value.type };
  if (value.type === "active" && "port" in value && typeof value.port === "number") return { type: "active", port: value.port, ...("build" in value && typeof value.build === "string" ? { build: value.build } : {}) };
  return undefined;
};

/** The number of the Discord frame a child says it has on disk. */
const storedFrame = (message: unknown): number | undefined => {
  const { type, n } = (typeof message === "object" && message !== null ? message : {}) as { type?: unknown; n?: unknown };
  return type === "stored" && typeof n === "number" ? n : undefined;
};

/**
 * The Discord gateway lives here, across deploys (src/supervisor/discord-gateway.ts): its dispatches go to the active child,
 * and wait in its line while none is (a handover, a crash restart) or until that child has them on disk. A child launched with RHOBOT_DISCORD_GATEWAY=supervisor
 * opens no gateway of its own.
 */
const discordToken = await keyringStore().get("discord-bot-token").catch((error: unknown) => {
  log(`supervisor: reading the Discord token failed: ${error instanceof Error ? error.message : String(error)}`);
  return undefined;
});
const discordGateway = discordToken ? startDiscordGateway({ token: discordToken, stateFile: join(dataDir, "supervisor-discord.json"), log }) : undefined;
const discordLine = discordGateway?.line;

/** What the supervisor starts, the gate included, and all that comes of it can fill the machine no further than this (runaway.ts). */
const limit = accountLimit(
  await listProcesses(runCommand).catch((error: unknown) => {
    log(`supervisor: processes not counted: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }),
  process.getuid?.() ?? -1,
);
const runLimited: Runner = (command, args, cwd, keep) => runCommand(...underLimit(limit, onPath(command), args), cwd, keep);
/** The running versions and their web processes. */
const launched = new Set<number>();

/** Starts an entrypoint of a release (units.ts); only the main one takes the Discord gateway's dispatches. */
const launch = (entry: string, args: string[]) => (dir: string, logFile: string): Child => {
  mkdirSync(dirname(logFile), { recursive: true });
  const fd = openSync(logFile, "a");
  const env = childSpawnEnv(discordGateway !== undefined);
  const child = spawn(...underLimit(limit, process.execPath, [entry, ...args]), { cwd: dir, stdio: ["ignore", fd, fd, "ipc"], env });
  closeSync(fd);
  const { pid } = child;
  if (pid !== undefined) {
    launched.add(pid);
    child.once("exit", () => launched.delete(pid));
  }
  const seen: ChildMessage[] = [];
  const listeners = new Set<() => void>();
  let taker: Parameters<DiscordLine["open"]>[0] | undefined;
  child.on("message", (message) => {
    if (storedFrame(message) !== undefined) return void discordLine?.stored(storedFrame(message) as number);
    const parsed = parseChildMessage(message);
    if (parsed === undefined) return;
    // Active: this child takes the gateway's dispatches, the waiting ones first. Drained: it takes no more.
    if (parsed.type === "active" && entry === MAIN_ENTRY) {
      taker = { send: (frame) => child.connected && (child.send(frame), true), stores: (message as { stores?: unknown }).stores === true };
      discordLine?.open(taker);
    } else if (parsed.type === "drained" && taker !== undefined) discordLine?.close(taker);
    seen.push(parsed);
    for (const listener of [...listeners]) listener();
  });
  child.once("exit", () => {
    if (taker !== undefined) discordLine?.close(taker);
  });
  const exited = new Promise<number | null>((resolve) => {
    child.once("exit", (code, signal) => resolve(code ?? (signal ? 128 : null)));
    child.once("error", (error) => {
      log(`supervisor: spawn in ${dir} failed: ${error.message}`);
      resolve(null);
    });
  });
  let gone = false;
  void exited.then(() => {
    gone = true;
    for (const listener of [...listeners]) listener();
  });
  return {
    kill: (signal) => void child.kill(signal),
    exited,
    send: (message) => {
      if (child.connected) child.send(message);
    },
    // Resolves with the first message of this type, including one that arrived earlier; undefined once the child is gone.
    waitFor: <T extends ChildMessage["type"]>(type: T) =>
      new Promise<Extract<ChildMessage, { type: T }> | undefined>((resolve) => {
        const check = () => {
          const found = seen.find((message): message is Extract<ChildMessage, { type: T }> => message.type === type);
          if (!found && !gone) return;
          listeners.delete(check);
          resolve(found);
        };
        listeners.add(check);
        check();
      }),
  };
};

// Keep the Mac awake while rhobot runs: caffeinate -i (no idle sleep) -s (no system sleep on AC power), tied to this core's
// pid with -w so it ends with the core however the core ends (a reload starts a new one for the new core).
if (process.platform === "darwin") {
  const awake = spawn("caffeinate", ["-i", "-s", "-w", String(process.pid)], { stdio: "ignore", detached: false });
  awake.on("error", (error) => log(`supervisor: caffeinate not started: ${error.message}`));
  awake.unref();
}

const proxy = settings.panel.enabled ? await startProxy({ port: settings.panel.port }) : undefined;

const supervisor = new Supervisor({
  dataDir,
  repo,
  node: process.execPath,
  run: runLimited,
  launch: launch(MAIN_ENTRY, ["--supervised", "--standby"]),
  ...(proxy === undefined ? {} : { launchWeb: launch(WEB_ENTRY, []) }),
  setTarget: (port) => proxy?.setTarget(port),
  setWebTarget: (port) => proxy?.setWebTarget(port),
  healthy: async (port) => {
    if (!settings.panel.enabled) return true;
    const res = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(2_000) });
    return res.status === 200;
  },
  logTail: (file) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").slice(-80).join("\n") : ""),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
  log,
  ...(coreSha === undefined ? {} : { pinned: coreSha }),
  onGood: (sha) => {
    publish(sha);
    void supervisorChanged(sha).then((changed) => (reload ||= changed));
  },
});

/**
 * Every good version also lands in git: it is audited (the tree guard: node_modules, huge blobs, secrets, private data) and
 * local main follows it (publishGood in releases.ts). Since 2026-12-11 it is no longer pushed on its own: the repo is meant to
 * go public, so origin main moves only by the user's push from the panel's Git card, after the same audit. Anything that keeps
 * git from matching what runs reaches the user as a deploy.failed outcome (a new web chat thread), not only as a log line.
 */
let publishing = Promise.resolve();
function publish(sha: string): void {
  // Also written to the running release's log, which the agent's log_tail reads: the supervisor's own log is out of its reach.
  const log = (message: string) => {
    logLine(message);
    try {
      appendFileSync(releaseLog(dataDir, sha), `${new Date().toISOString()} ${message}\n`);
    } catch {}
  };
  publishing = publishing
    .then(async () => {
      const { problems, kinds, notes } = await publishGood(runCommand, repo, sha, process.execPath, { push: false });
      for (const note of notes) log(`supervisor: ${note}`);
      for (const problem of problems) log(`supervisor: ${problem}`);
      // Told once per change of problem kinds, not on every deploy and core start while the same problem stands.
      const change = recordNotice(dataDir, "publish", kinds);
      if (change === "raise") notify(sha, "publish", `${sha} deployed and runs, but git does not match it: ${problems.join("; ")}`);
      if (change === "clear") notify(sha, "publish-resolved", `git matches the running version again: local main is at ${sha} (origin main follows on a push from the panel). The earlier publish problem is resolved; nothing to do.`);
    })
    .catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      log(`supervisor: publishing ${sha} failed: ${reason}`);
      if (recordNotice(dataDir, "publish", ["error"]) === "raise") notify(sha, "publish", `${sha} deployed and runs, but publishing it to git failed: ${reason}`);
    });
}

/**
 * Under the launcher, a good version whose core code differs from the running core's asks for a reload. Only the files the
 * core itself runs count: rhobot-side code that merely lives in src/supervisor (self-commit.ts, batch.ts, deploy-route.ts) or
 * src/config (secrets.ts) and package.json changes run in the child, which the deploy already switched.
 */
const CORE_FILES = ["src/supervisor/main.ts", "src/supervisor/supervisor.ts", "src/supervisor/units.ts", "src/supervisor/releases.ts", "src/supervisor/run.ts", "src/supervisor/runaway.ts", "src/supervisor/tree-guard.ts", "src/supervisor/state.ts", "src/supervisor/proxy.ts", "src/supervisor/discord-gateway.ts", "src/supervisor/discord-line.ts", "src/config/secrets.ts", "src/config/paths.ts", "src/config/on-path.ts", "src/config/settings.ts"];
let reload = false;
async function supervisorChanged(sha: string): Promise<boolean> {
  if (!coreEnv.core || coreSha === undefined) return false;
  const diff = await runCommand("git", ["-C", repo, "diff", "--quiet", coreSha, sha, "--", ...CORE_FILES], repo);
  return diff.code === 1;
}

// Before the first version starts, so that one is watched too.
watchRunaways({
  run: runCommand,
  core: process.pid,
  own: () => launched,
  log,
  onKilled: ({ count, root, commonest, times }) => {
    const what = `${count} processes killed (number of times since the supervisor started: ${times}). They began with: ${root} — the most common: ${commonest}`;
    log(`supervisor: runaway: ${what}`);
    notify(supervisor.state.current ?? "", "runaway", `No deploy failed. Something rhobot started multiplied and was stopped before it filled the machine: ${what}. Tell the user what it was, find which thread or task ran it, and keep it from running again before anything else.`);
  },
});

await supervisor.start();
// A core (re)start publishes the good version it found too: a deploy's own onGood ran in the core before it.
if (supervisor.state.good !== undefined) publish(supervisor.state.good);
log(`supervisor: running ${supervisor.state.current} from ${dataDir}/releases (core ${coreSha ?? "repo"})`);
const timer = setInterval(
  () =>
    void supervisor
      .tick()
      .then(() => {
        // A tick that found a deploy running returns at once: reloading then would interrupt that deploy (2026-12-07,
        // three deploys cut short by "the supervisor restarted during this deploy"). Reload only between deploys.
        if (!reload || supervisor.busy) return;
        log("supervisor: a deploy changed the supervisor's own code; reloading the core from the good release");
        return shutdown(RELOAD);
      })
      .catch((error: unknown) => log(`supervisor: ${error instanceof Error ? error.stack : String(error)}`)),
  2_000,
);

let shuttingDown = false;
async function shutdown(code = 0): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(timer);
  // A reload drains the child like a deploy's handover does, so running turns finish instead of being cut by SIGTERM; the
  // new core then starts it again from the good release (2026-12-07, "supervisor를 만든 의미가 없잖음").
  await supervisor.stop({ drain: code === RELOAD });
  discordGateway?.stop();
  await proxy?.close();
  process.exit(code);
}

/** launchd's entry: runs the core (this file with RHOBOT_SUPERVISOR_CORE=1) from the good release, again on RELOAD. */
async function launcher(): Promise<never> {
  const self = fileURLToPath(new URL("../..", import.meta.url));
  let core: ReturnType<typeof spawn> | undefined;
  const forward = (signal: NodeJS.Signals) => () => (core ? core.kill(signal) : process.exit(0));
  process.once("SIGTERM", forward("SIGTERM"));
  process.once("SIGINT", forward("SIGINT"));
  let fallback = false;
  for (;;) {
    const good = readState(dataDir).good;
    let fromRelease = false;
    if (!fallback && good !== undefined) {
      // A good release that is missing or half made is made now (2026-12-07: the launcher ran the repo's stale core for two
      // days because releases/<good> lacked node_modules); the repo's core is only the last resort, and the user hears of it.
      const complete = (dir: string) => existsSync(join(dir, "src", "supervisor", "main.ts")) && existsSync(join(dir, "node_modules"));
      let why: string | undefined;
      if (!complete(releaseDir(dataDir, good))) {
        log(`supervisor launcher: release ${good} missing or incomplete; preparing it`);
        const prepared = await prepareRelease(runCommand, self, dataDir, good).catch((error: unknown) => ({ ok: false as const, reason: error instanceof Error ? error.message : String(error) }));
        if (!prepared.ok) why = `preparing release ${good} failed: ${prepared.reason.slice(-1500)}`;
        else if (!complete(prepared.dir)) why = `release ${good} has no src/supervisor/main.ts or node_modules even after preparing it`;
      }
      fromRelease = why === undefined;
      if (why !== undefined) {
        log(`supervisor launcher: ${why}; falling back to the repo's core`);
        if (recordNotice(dataDir, "supervisor-fallback", [`prepare ${good}`]) === "raise") notify(good, "supervisor-fallback", `the supervisor runs the repo checkout's own core instead of the good release ${good} (deploys and publishing may be stale): ${why}`);
      }
    }
    const cwd = fromRelease && good !== undefined ? releaseDir(dataDir, good) : self;
    const sha = fromRelease ? good : undefined;
    log(`supervisor launcher: core from ${fromRelease ? `release ${good}` : "the repo"}`);
    const started = Date.now();
    core = spawn(process.execPath, [join(cwd, "src", "supervisor", "main.ts")], {
      cwd,
      stdio: "inherit",
      env: supervisorCoreSpawnEnv(self, sha),
    });
    // A release core that stays up a minute ends the fallback episode: a later fallback is told again (no notice for that).
    const settled = fromRelease ? setTimeout(() => {
          try {
            recordNotice(dataDir, "supervisor-fallback", []);
          } catch {}
        }, 60_000) : undefined;
    const code = await new Promise<number | null>((resolve) => core!.once("exit", (c, signal) => resolve(c ?? (signal ? 128 : null))));
    clearTimeout(settled);
    core = undefined;
    if (code === RELOAD) {
      fallback = false;
      continue;
    }
    // A release core that dies within a minute is not trusted again until the next reload: run the repo's own instead.
    if (fromRelease && code !== 0 && Date.now() - started < 60_000) {
      log(`supervisor launcher: core from ${good} exited ${code} at once; falling back to the repo's core`);
      if (recordNotice(dataDir, "supervisor-fallback", [`exit ${good}`]) === "raise") notify(good ?? "unknown", "supervisor-fallback", `the supervisor core from the good release ${good} exited ${code} within a minute; the repo checkout's own core runs instead until the next reload`);
      fallback = true;
      continue;
    }
    process.exit(code ?? 1);
  }
}
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
