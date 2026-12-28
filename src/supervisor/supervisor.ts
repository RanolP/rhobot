import { existsSync } from "node:fs";
import { join } from "node:path";
import { gate, prepareRelease, pruneReleases, releaseDir, releaseLog, seedBuildInfo, treeCheck } from "./releases.ts";
import { WHOLE_DIFF, type Runner } from "./run.ts";
import { claimRequest, finishRequest, readState, recordDeploy, takeInflight, writeOutcome, writeState, type DeployRequest, type DeployState, type DeployStep } from "./state.ts";
import { unitsChanged, WEB_ENTRY } from "./units.ts";

/**
 * What a child reports over IPC: standby once it can be activated, active (with its panel port) once it serves, drained once
 * its work is done. The web process only ever says active, with the build of the pages it serves.
 */
export type ChildMessage = { type: "standby" } | { type: "active"; port: number; build?: string } | { type: "drained" };
/**
 * What the supervisor tells the main child: activate from standby, drain (let long tool calls end, stop intake, suspend the
 * work; withinMs: killed after that), exit once drained; web
 * names the build of the pages the web process serves (null: none runs), so open panels reload when it changes; prompts
 * names the config directory to read prompts from, once a newer release than the child's own is good.
 */
export type SupervisorMessage = { type: "activate" } | { type: "drain"; withinMs: number } | { type: "exit" } | { type: "web"; build: string | null } | { type: "prompts"; dir: string };

/**
 * A running rhobot: exited resolves with its exit code once it is gone. send goes over IPC; waitFor resolves with the first
 * message of that type (also one that arrived before the call), or undefined if the child exits first.
 */
export type Child = {
  kill: (signal: NodeJS.Signals) => void;
  exited: Promise<number | null>;
  send: (message: SupervisorMessage) => void;
  waitFor: <T extends ChildMessage["type"]>(type: T) => Promise<Extract<ChildMessage, { type: T }> | undefined>;
};

export type SupervisorOptions = {
  dataDir: string;
  repo: string;
  node: string;
  run: Runner;
  /** Starts `node src/main.ts --standby` in the release dir, output appended to logFile, with an IPC channel. */
  launch: (dir: string, logFile: string) => Child;
  /** Starts the release's web process (src/panel/web.ts) the same way; left out when there is no panel to serve. */
  launchWeb?: (dir: string, logFile: string) => Child;
  /** Where the front proxy sends page requests; undefined sends them to the main child. */
  setWebTarget?: (port: number | undefined) => void;
  /** Which processes the changed files between two release dirs reach (units.ts). */
  unitsChanged?: (oldDir: string, newDir: string, changed: readonly string[]) => Promise<"web" | "all">;
  /** True once the panel on that port answers /healthz; polled until healthTimeoutMs. */
  healthy: (port: number) => Promise<boolean>;
  /** Where the front proxy sends requests; undefined makes it hold them. */
  setTarget?: (port: number | undefined) => void;
  logTail: (file: string) => string;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  log: (message: string) => void;
  healthTimeoutMs?: number;
  stopTimeoutMs?: number;
  /** How long a draining child may take before it is killed. Most of it the child still serves, waiting for a long tool call to end. */
  drainTimeoutMs?: number;
  /** The release the supervisor itself runs from: never pruned while it runs. */
  pinned?: string;
  /** Called once a deploy made sha good (after pruning), e.g. to reload the supervisor when its own code changed. */
  onGood?: (sha: string) => void;
};

const BACKOFF_MS = [1_000, 5_000, 30_000];
const CRASH_WINDOW_MS = 5 * 60_000;
const CRASHES = 3;

/** A web process that serves, and the release it runs from. */
type Web = { child: Child; sha: string; dir: string; port: number; build: string | undefined };

/**
 * Owns the one main rhobot process and the stateless web process beside it that serves the panel's pages. A deploy that
 * reaches only the web process or the prompts swaps that one, tells the main one where the prompts are now and leaves it, with its running turns, alone. Any other goes so: a deploy request's sha is prepared and gated while the current version keeps running, then
 * switched in by a blue-green handover (next in standby, current drains, next activates) and becomes good as soon as it reports healthy; a candidate that fails the handover's health check is replaced by
 * the last good sha, and a later crash is handled by the crash restart. A good version that keeps crashing falls back to the one before it. Every result also goes to the
 * outbox, where the running rhobot turns it into a deploy.* event.
 */
export class Supervisor {
  readonly #o: Required<Omit<SupervisorOptions, "pinned" | "onGood" | "launchWeb">> & Pick<SupervisorOptions, "pinned" | "onGood" | "launchWeb">;
  #state: DeployState;
  #child: Child | undefined;
  /** The release the main child was started from: older than good after a deploy of the web process alone. */
  #childSha: string | undefined;
  #web: Web | undefined;
  /** Moves whenever which web process should serve is settled anew, so a start or a retry that was overtaken gives up. */
  #webTurn = 0;
  #webCrashes: number[] = [];
  #busy = false;
  #stopping = false;
  #crashes: number[] = [];

  constructor(options: SupervisorOptions) {
    this.#o = { healthTimeoutMs: 30_000, stopTimeoutMs: 60_000, drainTimeoutMs: 15 * 60_000, setTarget: () => {}, setWebTarget: () => {}, unitsChanged, ...options };
    this.#state = readState(options.dataDir);
  }

  get state(): DeployState {
    return this.#state;
  }

  /** A deploy is being handled: a reload of the core now would cut it short. */
  get busy(): boolean {
    return this.#busy;
  }

  #save(patch: Partial<DeployState>): void {
    this.#state = { ...this.#state, ...patch };
    writeState(this.#o.dataDir, this.#state);
  }

  /** Runs the good sha; with no state yet, the repo's HEAD becomes good without a gate (bootstrap). */
  async start(): Promise<void> {
    // A deploy cut short by a stop or crash: its thread still waits for a deploy.* event.
    for (const request of takeInflight(this.#o.dataDir, this.#o.log)) {
      const reason = "the supervisor restarted during this deploy; request it again";
      const tag = { ...(request.threadId === undefined ? {} : { threadId: request.threadId }), ...(request.id === undefined ? {} : { id: request.id }) };
      if (request.id !== undefined) recordDeploy(this.#o.dataDir, request.id, { step: "failed", sha: request.sha, stage: "interrupted", reason });
      writeOutcome(this.#o.dataDir, { result: "failed", sha: request.sha, stage: "interrupted", reason, ...tag });
    }
    let good = this.#state.good;
    if (good === undefined) {
      const head = await this.#o.run("git", ["-C", this.#o.repo, "rev-parse", "HEAD"], this.#o.repo);
      if (head.code !== 0) throw new Error(`git rev-parse HEAD exited ${head.code}: ${head.output}`);
      good = head.output.trim();
      this.#save({ good });
    }
    const prepared = await prepareRelease(this.#o.run, this.#o.repo, this.#o.dataDir, good);
    if (!prepared.ok) throw new Error(`good release ${good} not prepared: ${prepared.reason}`);
    this.#run(good, prepared.dir);
    void this.#keepWeb(good, prepared.dir);
  }

  /** Starts the release's web process and waits until it serves; web undefined when the release has none. */
  async #startWeb(sha: string, dir: string): Promise<{ ok: true; web: Web | undefined } | { ok: false; reason: string }> {
    if (this.#o.launchWeb === undefined || !existsSync(join(dir, WEB_ENTRY))) return { ok: true, web: undefined };
    const child = this.#o.launchWeb(dir, releaseLog(this.#o.dataDir, sha));
    const deadline = this.#o.now() + this.#o.healthTimeoutMs;
    const active = await Promise.race([child.waitFor("active"), this.#o.sleep(this.#o.healthTimeoutMs).then(() => undefined)]);
    if (active !== undefined) {
      do {
        if (await this.#o.healthy(active.port).catch(() => false)) return { ok: true, web: { child, sha, dir, port: active.port, build: active.build } };
        await this.#o.sleep(1_000);
      } while (this.#o.now() < deadline);
    }
    child.kill("SIGKILL");
    return { ok: false, reason: active === undefined ? `the web process was not active within ${this.#o.healthTimeoutMs} ms (or it exited)` : `the web process gave no /healthz 200 within ${this.#o.healthTimeoutMs} ms` };
  }

  /** Makes next the web process that serves (undefined: the main child serves its own pages) and stops the one before it. */
  #adoptWeb(next: Web | undefined): void {
    const old = this.#web;
    this.#webTurn++;
    this.#web = next;
    this.#o.setWebTarget(next?.port);
    // After the switch: a page that reloads on this must get the new one.
    this.#tellWeb(this.#child);
    old?.child.kill("SIGTERM");
    if (next === undefined) return;
    void next.child.exited.then(async (code) => {
      if (this.#web !== next || this.#stopping) return;
      this.#adoptWeb(undefined);
      const turn = this.#webTurn;
      const now = this.#o.now();
      this.#webCrashes = [...this.#webCrashes.filter((t) => now - t < CRASH_WINDOW_MS), now];
      this.#o.log(`supervisor: web ${next.sha} exited with code ${code} (${this.#webCrashes.length} in 5 min); the main process serves the pages until it is back`);
      await this.#o.sleep(BACKOFF_MS[Math.min(this.#webCrashes.length, BACKOFF_MS.length) - 1] ?? 30_000);
      if (turn === this.#webTurn && !this.#stopping) await this.#keepWeb(next.sha, next.dir);
    });
  }

  #tellWeb(child: Child | undefined): void {
    if (this.#o.launchWeb !== undefined) child?.send({ type: "web", build: this.#web?.build ?? null });
  }

  /** Gets the web process of a release serving outside a deploy (first start, crash, fallback), trying again until it does or something else is settled. */
  async #keepWeb(sha: string, dir: string): Promise<void> {
    const turn = ++this.#webTurn;
    for (let failures = 0; ; failures++) {
      const started = await this.#startWeb(sha, dir);
      if (turn !== this.#webTurn || this.#stopping) {
        if (started.ok) started.web?.child.kill("SIGTERM");
        return;
      }
      if (started.ok) return this.#adoptWeb(started.web);
      this.#o.log(`supervisor: web ${sha} not serving: ${started.reason}`);
      await this.#o.sleep(BACKOFF_MS[Math.min(failures, BACKOFF_MS.length - 1)] ?? 30_000);
      if (turn !== this.#webTurn || this.#stopping) return;
    }
  }

  /** Whether going from good to sha can leave the main child as it is. Unsure means no. */
  async #webOnly(good: string, sha: string, dir: string): Promise<boolean> {
    if (this.#child === undefined) return false;
    // Both sides of a rename are listed: the old path may be the main child's.
    const diff = await this.#o.run("git", ["-c", "core.quotePath=false", "-C", this.#o.repo, "diff", "--name-only", "--no-renames", good, sha], this.#o.repo, WHOLE_DIFF);
    if (diff.code !== 0) return false;
    try {
      return (await this.#o.unitsChanged(releaseDir(this.#o.dataDir, good), dir, diff.output.split("\n").filter(Boolean))) === "web";
    } catch (error) {
      this.#o.log(`supervisor: reading what ${sha} changes failed, replacing every process: ${error instanceof Error ? error.message.slice(0, 500) : String(error)}`);
      return false;
    }
  }

  /** A release without the proxy cannot speak the standby/IPC protocol: launching it would leave nothing to serve. */
  static #speaksProtocol(dir: string): boolean {
    return existsSync(join(dir, "src", "supervisor", "proxy.ts"));
  }

  /** Handles queued deploy requests one at a time; a call while one is running returns at once. */
  async tick(): Promise<void> {
    if (this.#busy || this.#stopping) return;
    this.#busy = true;
    try {
      for (let claimed = claimRequest(this.#o.dataDir, this.#o.log); claimed && !this.#stopping; claimed = claimRequest(this.#o.dataDir, this.#o.log)) {
        // A deploy cut short by stop() keeps its inflight file, so the next start reports it to the waiting thread.
        if ((await this.deploy(claimed.request)) === "done") finishRequest(claimed.file);
      }
    } finally {
      this.#busy = false;
    }
  }

  async deploy(request: DeployRequest): Promise<"done" | "interrupted"> {
    const { threadId, id } = request;
    let sha = request.sha;
    const at = () => new Date(this.#o.now()).toISOString();
    const tag = { ...(threadId === undefined ? {} : { threadId }), ...(id === undefined ? {} : { id }) };
    const record = (step: DeployStep) => {
      if (id !== undefined) recordDeploy(this.#o.dataDir, id, step);
    };
    // Wall time of each stage, carried on the outcome so the deploy.* event says where a slow deploy spent its time.
    const timings: Record<string, number> = {};
    const timed = async <T>(stage: string, work: () => Promise<T>): Promise<T> => {
      const started = this.#o.now();
      try {
        return await work();
      } finally {
        timings[stage] = this.#o.now() - started;
      }
    };
    const fail = (stage: string, reason: string, logTail?: string) => {
      this.#o.log(`supervisor: deploy ${sha} failed at ${stage}: ${reason.slice(0, 500)}`);
      this.#save({ lastDeploy: { sha, at: at(), result: "failed", stage, reason: reason.slice(0, 2000) } });
      record({ step: "failed", sha, stage, reason: reason.slice(0, 2000) });
      writeOutcome(this.#o.dataDir, { result: "failed", sha, stage, reason, ...(logTail === undefined ? {} : { logTail }), ...tag, timings });
    };
    this.#o.log(`supervisor: deploying ${sha} (${request.reason})`);
    record({ step: "started" });
    // Merge queue: every request lands as its diff on the running good version at the moment it is dequeued, agent or
    // manual alike; only an explicit rollback goes back. (2026-12-03: a manual request for 8afa1bc waited while agent
    // deploy 6e2d03c went good, then deployed as-is and silently dropped it.) The good version often moves while a
    // request waits, so a clean merge of it is made here (a merge commit, no worktree touched); only a conflict fails.
    const good = this.#state.good;
    if (good !== undefined && request.rollback !== true) {
      const ancestor = await this.#o.run("git", ["-C", this.#o.repo, "merge-base", "--is-ancestor", good, sha], this.#o.repo);
      if (ancestor.code !== 0) {
        const merged = await this.#mergeGood(good, sha);
        if (merged === undefined) return (fail("stale-base", `${sha} does not contain the running good version ${good} and does not merge with it cleanly; merge it first`), "done");
        this.#o.log(`supervisor: ${sha} lacked the running good version ${good}; deploying the clean merge ${merged}`);
        sha = merged;
        record({ step: "merged", sha });
      }
    }
    // Before anything of the candidate runs (pnpm install included): nothing it brings in beyond origin and the running good
    // version may be node_modules or a huge blob, in its tip tree or in any commit before it.
    const known = good === undefined ? [] : [good];
    const tree = await timed("history", () => treeCheck(this.#o.run, this.#o.node, this.#o.repo, sha, known));
    if (!tree.ok) return (fail("tree", tree.reason), "done");
    const prepared = await timed("prepare", () => prepareRelease(this.#o.run, this.#o.repo, this.#o.dataDir, sha));
    if (!prepared.ok) return (fail("prepare", prepared.reason), "done");
    if (good !== undefined) seedBuildInfo(releaseDir(this.#o.dataDir, good), prepared.dir);
    const checked = await gate(this.#o.run, this.#o.node, prepared.dir, undefined, known, timings);
    if (!checked.ok) return (fail(checked.stage, checked.reason), "done");
    if (this.#stopping) return "interrupted";

    const succeed = async (previousGood: string | undefined) => {
      this.#save({ previousGood, good: sha, current: sha, lastDeploy: { sha, at: at(), result: "ok", ...(threadId === undefined ? {} : { threadId }) } });
      record({ step: "succeeded", sha });
      writeOutcome(this.#o.dataDir, { result: "ok", sha, ...tag, timings });
      this.#o.log(`supervisor: ${sha} is good`);
      await pruneReleases(this.#o.run, this.#o.repo, this.#o.dataDir, new Set([this.#childSha, this.#state.current, this.#state.good, this.#state.previousGood, this.#o.pinned].filter((s): s is string => s !== undefined)));
      this.#o.onGood?.(sha);
    };
    const webOnly = good !== undefined && (await this.#webOnly(good, sha, prepared.dir));
    // The new web process serves before anything running is touched, so one that cannot start costs nothing.
    const started = await timed("web", () => this.#startWeb(sha, prepared.dir));
    const dropWeb = () => {
      if (started.ok) started.web?.child.kill("SIGTERM");
    };
    if (this.#stopping) return (dropWeb(), "interrupted");
    if (!started.ok) return (fail("web", started.reason, this.#o.logTail(releaseLog(this.#o.dataDir, sha))), "done");
    // The main child may have crashed meanwhile: then the full switch below starts the new one.
    if (webOnly && started.web !== undefined && this.#child !== undefined) {
      this.#adoptWeb(started.web);
      // Told on every such deploy, prompts changed or not: the release it reads them from now is pruned once it is not good.
      this.#child.send({ type: "prompts", dir: join(prepared.dir, "config") });
      this.#o.log(`supervisor: ${sha} changes only pages or prompts; the main process stays on ${this.#childSha}`);
      // The main child's code is the same in both, so the version to fall back to when it crashes is still the one before.
      return (await succeed(this.#state.previousGood), "done");
    }

    const switched = await timed("handover", () => this.#handover(sha, prepared.dir, { watchExit: false, currentBad: false, timings }));
    if (this.#stopping) return (dropWeb(), "interrupted");
    if (!switched.ok) dropWeb();
    // A candidate that never reached standby leaves the running version untouched: nothing to roll back.
    if (!switched.ok && switched.untouched) return (fail(switched.stage, switched.reason, this.#o.logTail(releaseLog(this.#o.dataDir, sha))), "done");
    if (switched.ok) {
      this.#watchExit(switched.child);
      this.#crashes = [];
      this.#adoptWeb(started.web);
      return (await succeed(this.#state.good), "done");
    }
    this.#o.setTarget(undefined); // the candidate is no good: requests hold while good is prepared instead of failing against it
    const tail = this.#o.logTail(releaseLog(this.#o.dataDir, sha));
    fail(switched.stage, switched.reason, tail);
    if (good === undefined) return (await this.#stopChild(), this.#o.log("supervisor: no good version to return to, nothing runs"), "done");
    const back = await prepareRelease(this.#o.run, this.#o.repo, this.#o.dataDir, good);
    if (!back.ok) return (await this.#stopChild(), this.#o.log(`supervisor: good release ${good} not prepared, nothing runs: ${back.reason}`), "done");
    // The same handover, back to good: the failed candidate is the one that drains.
    const returned = await this.#handover(good, back.dir, { watchExit: true, currentBad: true });
    if (!returned.ok) {
      // The crash restart stays armed (it watches the child already), so a slow good version still gets its chance.
      this.#o.log(`supervisor: good ${good} slow to restore (${returned.stage}: ${returned.reason}), crash restart stays armed`);
    }
    return "done";
  }

  /** A merge commit of good into sha (parents sha, good) when the two merge without conflict; undefined otherwise. */
  async #mergeGood(good: string, sha: string): Promise<string | undefined> {
    const repo = this.#o.repo;
    const tree = await this.#o.run("git", ["-C", repo, "merge-tree", "--write-tree", sha, good], repo);
    const treeId = tree.output.trim().split("\n")[0] ?? "";
    if (tree.code !== 0 || !/^[0-9a-f]+$/.test(treeId)) return undefined;
    const commit = await this.#o.run("git", ["-C", repo, "-c", "commit.gpgsign=false", "-c", "user.name=rhobot", "-c", "user.email=rhobot@localhost", "commit-tree", treeId, "-p", sha, "-p", good, "-m", `Merge running version ${good.slice(0, 8)} into ${sha.slice(0, 8)}`], repo);
    const commitId = commit.output.trim();
    return commit.code === 0 && /^[0-9a-f]+$/.test(commitId) ? commitId : undefined;
  }

  /**
   * Stops the child for good. drain: the same graceful path a handover uses (stop intake, finish running turns, exit on our
   * go), for a core reload that should not cut work short; without it SIGTERM (launchd's stop, which has a short timeout).
   */
  async stop(options: { drain?: boolean } = {}): Promise<void> {
    this.#stopping = true;
    if (options.drain) await this.#drainChild();
    else await this.#stopChild();
    // Last, so the panel's pages open while the main child drains.
    const web = this.#web;
    this.#web = undefined;
    this.#o.setWebTarget(undefined);
    web?.child.kill("SIGTERM");
  }

  async #drainChild(): Promise<void> {
    const child = this.#child;
    if (!child) return;
    this.#child = undefined;
    child.send({ type: "drain", withinMs: this.#o.drainTimeoutMs });
    const drained = await Promise.race([child.waitFor("drained"), child.exited.then(() => undefined), this.#o.sleep(this.#o.drainTimeoutMs).then(() => undefined)]);
    this.#o.setTarget(undefined);
    if (drained !== undefined) child.send({ type: "exit" });
    const gone = await Promise.race([child.exited.then(() => true), this.#o.sleep(this.#o.stopTimeoutMs).then(() => false)]);
    if (!gone) {
      child.kill("SIGKILL");
      await child.exited;
    }
  }

  /**
   * The blue-green switch. Next starts in standby while current keeps serving; once next is ready, current drains and
   * exits, requests hold at the proxy, next activates and, healthy, becomes the proxy target. A failure at standby leaves
   * current untouched (untouched: true); a later one leaves next as this.#child for the caller to replace.
   */
  async #handover(sha: string, dir: string, how: { watchExit: boolean; currentBad: boolean; timings?: Record<string, number> }): Promise<{ ok: true; child: Child; port: number } | { ok: false; stage: string; reason: string; untouched: boolean }> {
    if (!Supervisor.#speaksProtocol(dir)) return { ok: false, stage: "protocol", reason: "release predates the standby/IPC protocol", untouched: true };
    // The handover's parts timed apart: boot (next starting while current still serves) costs the user nothing, drain and
    // activate (requests held at the proxy) are the downtime a blue-green switch should shrink.
    let mark = this.#o.now();
    const lap = (stage: string) => {
      const now = this.#o.now();
      if (how.timings !== undefined) how.timings[stage] = now - mark;
      mark = now;
    };
    const next = this.#o.launch(dir, releaseLog(this.#o.dataDir, sha));
    const within = <T>(promise: Promise<T>, ms: number) => Promise.race([promise, this.#o.sleep(ms).then(() => undefined)]);
    const standby = await within(next.waitFor("standby"), this.#o.healthTimeoutMs);
    lap("handover.boot");
    if (standby === undefined) {
      next.kill("SIGKILL");
      return { ok: false, stage: "standby", reason: `no standby within ${this.#o.healthTimeoutMs} ms (or it exited)`, untouched: true };
    }
    const current = this.#child;
    // A candidate that failed has nothing worth serving: requests hold instead of failing against it.
    if (how.currentBad) this.#o.setTarget(undefined);
    if (current) {
      this.#child = undefined; // its exit is ours, not a crash
      current.send({ type: "drain", withinMs: this.#o.drainTimeoutMs });
      // Drained means its work is done and it takes no more requests: the proxy holds from here, then it may exit.
      const drained = await Promise.race([current.waitFor("drained"), current.exited.then(() => undefined), this.#o.sleep(this.#o.drainTimeoutMs).then(() => undefined)]);
      this.#o.setTarget(undefined);
      if (drained !== undefined) current.send({ type: "exit" });
      const gone = await Promise.race([current.exited.then(() => true), this.#o.sleep(this.#o.stopTimeoutMs).then(() => false)]);
      if (!gone) {
        current.kill("SIGKILL");
        await current.exited;
      }
    }
    lap("handover.drain");
    this.#o.setTarget(undefined);
    this.#child = next;
    this.#childSha = sha;
    this.#save({ current: sha });
    // Armed before activation so a candidate that dies, or a good version slow to report, is never left unwatched.
    if (how.watchExit) this.#watchExit(next);
    void next.waitFor("active").then((message) => {
      if (message !== undefined && this.#child === next) this.#o.setTarget(message.port);
    });
    this.#tellWeb(next);
    next.send({ type: "activate" });
    const active = await within(next.waitFor("active"), this.#o.healthTimeoutMs);
    const port = active?.port;
    if (port === undefined) return { ok: false, stage: "health", reason: `not active within ${this.#o.healthTimeoutMs} ms (or it exited)`, untouched: false };
    const deadline = this.#o.now() + this.#o.healthTimeoutMs;
    let healthy = false;
    while (!healthy && this.#o.now() < deadline) {
      healthy = await this.#o.healthy(port).catch(() => false);
      if (!healthy) await this.#o.sleep(1_000);
    }
    lap("handover.activate");
    if (!healthy) return { ok: false, stage: "health", reason: `no /healthz 200 within ${this.#o.healthTimeoutMs} ms`, untouched: false };
    return { ok: true, child: next, port };
  }

  /** Launches and activates at once (first start, crash restart): requests hold at the proxy until it reports active. */
  #run(sha: string, dir: string): Child | undefined {
    if (!Supervisor.#speaksProtocol(dir)) {
      this.#o.log(`supervisor: ${sha} not started: release predates the standby/IPC protocol`);
      return undefined;
    }
    const child = this.#o.launch(dir, releaseLog(this.#o.dataDir, sha));
    this.#child = child;
    this.#childSha = sha;
    this.#save({ current: sha });
    void child.waitFor("standby").then((message) => {
      if (message === undefined) return;
      this.#tellWeb(child);
      child.send({ type: "activate" });
    });
    void child.waitFor("active").then((message) => {
      if (message !== undefined && this.#child === child) this.#o.setTarget(message.port);
    });
    this.#watchExit(child);
    return child;
  }

  /** An exit nobody asked for: restart with backoff, or after CRASHES in CRASH_WINDOW_MS fall back to previousGood. */
  #watchExit(child: Child): void {
    void child.exited.then(async (code) => {
      if (this.#child !== child || this.#stopping) return;
      this.#child = undefined;
      this.#o.setTarget(undefined);
      const now = this.#o.now();
      this.#crashes = [...this.#crashes.filter((t) => now - t < CRASH_WINDOW_MS), now];
      const sha = this.#state.current;
      if (sha === undefined) return;
      this.#o.log(`supervisor: ${sha} exited with code ${code} (${this.#crashes.length} in 5 min)`);
      const fallback = this.#state.previousGood;
      if (this.#crashes.length >= CRASHES && fallback !== undefined && fallback !== sha) {
        this.#crashes = [];
        const prepared = await prepareRelease(this.#o.run, this.#o.repo, this.#o.dataDir, fallback);
        if (prepared.ok) {
          const restored = await this.#handover(fallback, prepared.dir, { watchExit: true, currentBad: true });
          if (restored.ok) {
            void this.#keepWeb(fallback, prepared.dir);
            // The thread that deployed the crashing sha still hears of the rollback while it is open.
            const deployer = this.#state.lastDeploy?.sha === sha ? this.#state.lastDeploy.threadId : undefined;
            this.#save({ good: fallback, previousGood: undefined, lastDeploy: { sha, at: new Date(now).toISOString(), result: "failed", stage: "crashloop", reason: `${CRASHES} exits in 5 min` } });
            const id = `crashloop-${now}`;
            const reason = `${CRASHES} exits in 5 min, rolled back to ${fallback}`;
            recordDeploy(this.#o.dataDir, id, { step: "failed", sha, stage: "crashloop", reason });
            writeOutcome(this.#o.dataDir, { result: "failed", sha, stage: "crashloop", reason, logTail: this.#o.logTail(releaseLog(this.#o.dataDir, sha)), id, ...(deployer === undefined ? {} : { threadId: deployer }) });
            return;
          }
          this.#o.log(`supervisor: fallback ${fallback} not started (${restored.stage}: ${restored.reason})`);
          return;
        }
        this.#o.log(`supervisor: fallback ${fallback} not prepared: ${prepared.reason}`);
      }
      await this.#o.sleep(BACKOFF_MS[Math.min(this.#crashes.length, BACKOFF_MS.length) - 1] ?? 30_000);
      if (this.#stopping || this.#child !== undefined) return;
      const prepared = await prepareRelease(this.#o.run, this.#o.repo, this.#o.dataDir, sha);
      if (prepared.ok) this.#run(sha, prepared.dir);
      else this.#o.log(`supervisor: ${sha} not restarted: ${prepared.reason}`);
    });
  }

  async #stopChild(): Promise<void> {
    const child = this.#child;
    if (!child) return;
    this.#child = undefined;
    child.kill("SIGTERM");
    const gone = await Promise.race([child.exited.then(() => true), this.#o.sleep(this.#o.stopTimeoutMs).then(() => false)]);
    if (!gone) {
      child.kill("SIGKILL");
      await child.exited;
    }
  }
}
