// Checks: deploy. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Orchestrator } from "../../src/orchestrator/orchestrator.ts";
import type { Event } from "../../src/orchestrator/event.ts";
import { ScriptedRouter } from "../../src/router/scripted.ts";
import { existsSync, readdirSync as listDir } from "node:fs";
import { request as httpRequest } from "node:http";
import { Supervisor, type Child, type ChildMessage } from "../../src/supervisor/supervisor.ts";
import { startProxy } from "../../src/supervisor/proxy.ts";
import { unitsChanged } from "../../src/supervisor/units.ts";
import { AgentCatalog } from "../../src/agents/agents.ts";
import { livePrompt, usePrompts } from "../../src/config/prompts.ts";
import { eventGuides } from "../../src/threads/event-guides.ts";
import { fileURLToPath } from "node:url";
import { gate as deployGate, seedBuildInfo, TS_BUILD_INFO, type Runner } from "../../src/supervisor/releases.ts";
import { slackBody } from "../../src/interfaces/slack.ts";
import { deliverOutcomes, readDeployHistory, writeDeployRequest, writeState, type DeployOutcome } from "../../src/supervisor/state.ts";
import { selfCheck } from "../../src/supervisor/self.ts";
import { createServer } from "node:http";
import { tmp, unspecifiedFile, logs, until, router, orchestrator, finish } from "./fixture.ts";

let passed = false;
try {
  // bv. Regression caught: a deploy switches before its gate passes, a failed gate stops the running version, a candidate
  // that never reports healthy stays (or its failure never reaches the agent with the log tail), a crash-looping good
  // version is restarted forever instead of falling back, or a deploy result carries a threadId whose thread has ended.
  {
    const sdir = await mkdtemp(join(tmp, "sup-"));
    const failing = new Set<string>();
    const unhealthy = new Set<string>();
    const run: Runner = async (command, args) => {
      if (args[2] === "rev-parse") return { code: 0, output: "aaa\n" };
      if (args[2] === "merge-base") return { code: args[5] === "stale" || args[5] === "behind" ? 1 : 0, output: "" };
      // "stale" conflicts with the good version; "behind" merges cleanly into the merge commit "abc123".
      if (args[2] === "merge-tree") return args[4] === "stale" ? { code: 1, output: "f00d\nCONFLICT (content)\n" } : { code: 0, output: "f00d\n" };
      if (args.includes("commit-tree")) return { code: 0, output: "abc123\n" };
      if (args[2] === "worktree" && args[3] === "add") {
        await mkdir(join(args[5] as string, "node_modules"), { recursive: true });
        await mkdir(join(args[5] as string, "src", "supervisor"), { recursive: true });
        await writeFile(join(args[5] as string, "src", "supervisor", "proxy.ts"), "");
        await mkdir(join(args[5] as string, "src", "panel"), { recursive: true });
        await writeFile(join(args[5] as string, "src", "panel", "web.ts"), "");
        return { code: 0, output: "" };
      }
      const sha = command.split("/").at(-4) ?? "";
      return command.endsWith("tsc") && failing.has(sha) ? { code: 2, output: "TS2322 boom" } : { code: 0, output: "" };
    };
    // A fake child speaks the IPC protocol: standby on launch, active (with a fresh port) on activate, drained on drain,
    // and it exits only when told to.
    // `log` is the one ordered record of what the supervisor did to children and to the proxy target.
    const noStandby = new Set<string>();
    const slowActive = new Set<string>(); // activate is held until released: `active` arrives after healthTimeoutMs
    const held: (() => void)[] = [];
    const log: string[] = [];
    const portSha = new Map<number, string>();
    let nextPort = 9000;
    type Fake = Child & { sha: string; signals: string[]; exit: (code: number | null) => void };
    const children: Fake[] = [];
    const launch = (dir: string): Fake => {
      const sha = dir.split("/").at(-1) as string;
      let resolveExit!: (code: number | null) => void;
      const exited = new Promise<number | null>((resolve) => (resolveExit = resolve));
      const seen: ChildMessage[] = [];
      const listeners = new Set<() => void>();
      let gone = false;
      const wake = () => { for (const listener of [...listeners]) listener(); };
      const emit = (message: ChildMessage) => { seen.push(message); wake(); };
      const finish = (code: number | null) => {
        if (gone) return;
        gone = true;
        log.push(`exit:${sha}`);
        resolveExit(code);
        wake();
      };
      const child: Fake = {
        sha, signals: [], exit: finish, exited,
        kill: (signal) => (child.signals.push(signal), finish(0)),
        send: (message) => {
          if (gone) return;
          if (message.type === "activate") {
            log.push(`activate:${sha}`);
            const port = ++nextPort;
            portSha.set(port, sha);
            if (slowActive.has(sha)) held.push(() => emit({ type: "active", port }));
            else emit({ type: "active", port, build: `build of ${sha}` });
          } else if (message.type === "web") {
            log.push(`told:${sha}:${message.build}`);
          } else if (message.type === "prompts") {
            log.push(`prompts:${sha}:${message.dir.split("/").slice(-2).join("/")}`);
          } else if (message.type === "drain") {
            log.push(`drain:${sha}`);
            queueMicrotask(() => { if (!gone) { log.push(`drained:${sha}`); emit({ type: "drained" }); } });
          } else if (message.type === "exit") {
            log.push(`exitmsg:${sha}`);
            queueMicrotask(() => finish(0));
          }
        },
        waitFor: (type) => new Promise((resolve) => {
          const check = () => {
            const found = seen.find((message): message is Extract<ChildMessage, { type: typeof type }> => message.type === type);
            if (!found && !gone) return;
            listeners.delete(check);
            resolve(found);
          };
          listeners.add(check);
          check();
        }),
      };
      log.push(`launch:${sha}`);
      children.push(child);
      if (!noStandby.has(sha)) queueMicrotask(() => { if (!gone) { log.push(`standby:${sha}`); emit({ type: "standby" }); } });
      return child;
    };
    let clock = 0;
    const sup = new Supervisor({
      dataDir: sdir, repo: "/repo", node: "node", run, launch,
      healthy: async () => true,
      setTarget: (port) => void log.push(`target:${port}`),
      logTail: () => "TAIL",
      sleep: async (ms) => { clock += ms; await new Promise((resolve) => setImmediate(resolve)); },
      now: () => clock,
      log: () => {},
    });
    const events: { type: string; payload: DeployOutcome; threadId?: string }[] = [];
    const drain = (open: string[]) => deliverOutcomes(sdir, (e) => ({ id: `ev${events.push(e)}` }), (id) => open.includes(id), () => {});

    await sup.start(); // empty state: HEAD becomes good without a gate
    assert.deepEqual([sup.state.good, sup.state.current, children.length], ["aaa", "aaa", 1]);
    await until(() => log.includes("target:9001"), "first start reaches active and becomes the proxy target");
    assert.deepEqual(log, ["launch:aaa", "standby:aaa", "activate:aaa", "target:9001"]);
    log.length = 0;

    failing.add("bad");
    writeDeployRequest(sdir, { sha: "bad", reason: "gate", threadId: "T1" });
    await sup.tick();
    assert.deepEqual([children.length, children[0]?.signals, sup.state.current, sup.state.lastDeploy?.stage], [1, [], "aaa", "typecheck"]);
    drain(["T1"]);
    assert.deepEqual([events[0]?.type, events[0]?.threadId, events[0]?.payload.reason?.includes("TS2322")], ["deploy.failed", "T1", true]);
    // The history row of that request: its thread, the failing stage, and the thread its result went to.
    const badRow = readDeployHistory(sdir)[0];
    assert.deepEqual([badRow?.threadId, badRow?.sha, badRow?.status, badRow?.stage, badRow?.deliveredTo, badRow?.eventId], ["T1", "bad", "failed", "typecheck", "thread:T1", "ev1"]);

    await sup.deploy({ sha: "bbb", reason: "good", threadId: "T2" });
    assert.deepEqual([children[0]?.signals, sup.state.current, sup.state.good, sup.state.previousGood], [[], "bbb", "bbb", "aaa"]);
    // Deploy order: next is standby before current drains; the target empties once current reports drained (before its exit
    // message, so no request lands on a closing panel) and stays empty until next is healthy.
    assert.deepEqual(log, ["launch:bbb", "standby:bbb", "drain:aaa", "drained:aaa", "target:undefined", "exitmsg:aaa", "exit:aaa", "target:undefined", "activate:bbb", "target:9002"]);
    drain([]);
    assert.deepEqual([events[1]?.type, "threadId" in (events[1] ?? {})], ["deploy.succeeded", false]);
    // Regression caught: the handover was one number, so the requests-held part (drain, activate) could not be told from the
    // boot that happens while the old version still serves.
    assert.deepEqual(["handover.boot", "handover.drain", "handover.activate"].map((k) => typeof events[1]?.payload.timings?.[k]), ["number", "number", "number"]);

    // A candidate that never reaches standby leaves the running version and the proxy target alone.
    noStandby.add("ddd");
    log.length = 0;
    await sup.deploy({ sha: "ddd", reason: "no standby" });
    assert.deepEqual([sup.state.current, sup.state.good, sup.state.lastDeploy?.stage, log.filter((e) => e.startsWith("drain:") || e.startsWith("target:")), children.findLast((c) => c.sha === "bbb")?.signals], ["bbb", "bbb", "standby", [], []]);
    assert.deepEqual(log.slice(0, 2), ["launch:ddd", "exit:ddd"]);
    drain([]);
    events.length = 2;

    // Regression caught: a candidate that is healthy at handover was held back before it became good, blocking the queue.
    log.length = 0;
    await sup.deploy({ sha: "ccc", reason: "good at once" });
    assert.deepEqual([children.at(-1)?.sha, sup.state.current, sup.state.good, sup.state.previousGood, sup.state.lastDeploy?.result], ["ccc", "ccc", "ccc", "bbb", "ok"]);
    drain([]);
    assert.deepEqual([events[2]?.type, events[2]?.payload.sha], ["deploy.succeeded", "ccc"]);

    for (let i = 1; i <= 3; i++) {
      const before = children.length;
      children.at(-1)?.exit(1);
      await until(() => children.length === before + 1, `restart ${i} after a crash`);
    }
    assert.deepEqual([children.at(-1)?.sha, sup.state.current, sup.state.good, sup.state.previousGood, sup.state.lastDeploy?.stage], ["bbb", "bbb", "bbb", undefined, "crashloop"]);
    drain([]);
    assert.deepEqual([events[3]?.payload.stage, events[3]?.payload.sha], ["crashloop", "ccc"]);
    // A request that lacks the running good version and does not merge with it is refused before any gate (stale-base).
    writeDeployRequest(sdir, { sha: "stale", reason: "old base", threadId: "T2" });
    await sup.tick();
    assert.deepEqual([sup.state.current, sup.state.lastDeploy?.stage, listDir(join(sdir, "supervisor", "inflight"))], ["bbb", "stale-base", []]);
    // Regression caught: an approved deploy is refused only because the good version moved while the user decided; a clean merge deploys instead.
    writeDeployRequest(sdir, { sha: "behind", reason: "good moved", threadId: "T2" });
    await sup.tick();
    assert.deepEqual([sup.state.current, sup.state.good, sup.state.previousGood, sup.state.lastDeploy?.result], ["abc123", "abc123", "bbb", "ok"]);
    // Regression caught: a manual request queued while good was older, then good moved (an agent deploy went good), deployed
    // as-is and dropped that commit; every request, manual included, now deploys as a merge with the running good version.
    log.length = 0;
    writeDeployRequest(sdir, { sha: "behind", reason: "manual, good moved" });
    await sup.tick();
    assert.deepEqual([sup.state.current, sup.state.good, sup.state.lastDeploy?.result, log.includes("launch:behind"), log.includes("launch:abc123")], ["abc123", "abc123", "ok", false, true]);
    // A rollback request is the one that goes back: its sha deploys unmerged.
    log.length = 0;
    writeDeployRequest(sdir, { sha: "behind", reason: "rollback", rollback: true });
    await sup.tick();
    assert.deepEqual([sup.state.current, sup.state.good, sup.state.lastDeploy?.result, log.includes("launch:behind")], ["behind", "behind", "ok", true]);
    await sup.stop();

    // A deploy cut short by a supervisor stop leaves its request in inflight/; the next start tells the waiting thread.
    await writeFile(join(sdir, "supervisor", "inflight", "1-cut.json"), JSON.stringify({ sha: "zzz", reason: "cut", threadId: "T3" }));
    const sup2 = new Supervisor({ dataDir: sdir, repo: "/repo", node: "node", run, launch, healthy: async () => true, logTail: () => "", sleep: async () => {}, now: () => clock, log: () => {} });
    await sup2.start();
    events.length = 0;
    drain(["T3"]);
    // Outcome files are read in filename order, which the run's timestamps can reorder: compare the outcomes as a multiset.
    const outcomeKey = (row: unknown[]) => JSON.stringify(row);
    const gotOutcomes = events.map((e) => outcomeKey([e.type, e.threadId, e.payload.stage])).sort();
    const wantOutcomes = [["deploy.failed", undefined, "stale-base"], ["deploy.succeeded", undefined, undefined], ["deploy.succeeded", undefined, undefined], ["deploy.succeeded", undefined, undefined], ["deploy.failed", "T3", "interrupted"]].map(outcomeKey).sort();
    assert.deepEqual(gotOutcomes, wantOutcomes);
    await sup2.stop();

    // Regression caught: a candidate that never reports healthy while good is slow to report `active` made the hand-back
    // stop good's child (nothing left running) and never set the proxy target once `active` arrived late.
    const sdir3 = await mkdtemp(join(tmp, "sup-slow-"));
    const sup3 = new Supervisor({ dataDir: sdir3, repo: "/repo", node: "node", run, launch, healthy: async (port) => !unhealthy.has(portSha.get(port) ?? ""), setTarget: (port) => void log.push(`target:${port}`), logTail: () => "", sleep: async (ms) => { clock += ms; await new Promise((resolve) => setImmediate(resolve)); }, now: () => clock, log: () => {} });
    await sup3.start();
    await sup3.deploy({ sha: "bbb", reason: "good" });
    slowActive.add("bbb");
    unhealthy.add("ccc");
    log.length = 0;
    await sup3.deploy({ sha: "ccc", reason: "unhealthy" });
    const slow = children.findLast((c) => c.sha === "bbb") as Fake;
    assert.deepEqual([slow.signals, slow.exited !== undefined, sup3.state.current], [[], true, "bbb"]);
    assert.equal(log.at(-1), "activate:bbb"); // not yet active, and still alive
    held.splice(0).forEach((release) => release());
    await until(() => /^target:\d+$/.test(log.at(-1) ?? ""), "a late `active` from the handed-back good sets the target");
    assert.equal(portSha.get(Number(log.at(-1)?.slice(7))), "bbb");
    // Regression caught: a core reload stopped the child with SIGTERM, cutting running turns; a draining stop hands over like a deploy.
    log.length = 0;
    await sup3.stop({ drain: true });
    assert.deepEqual([slow.signals, log], [[], ["drain:bbb", "drained:bbb", "target:undefined", "exitmsg:bbb", "exit:bbb"]]);
    slowActive.clear();

    // Regression caught: a crash-loop fallback to a release without the proxy (predates the protocol) launched it anyway and
    // recorded it as good, leaving nothing serving.
    const sdir4 = await mkdtemp(join(tmp, "sup-old-"));
    const releases4 = join(sdir4, "releases", "old");
    await mkdir(join(releases4, "node_modules"), { recursive: true });
    writeState(sdir4, { good: "new", current: "new", previousGood: "old" });
    const sup4 = new Supervisor({ dataDir: sdir4, repo: "/repo", node: "node", run, launch, healthy: async () => true, logTail: () => "", sleep: async () => {}, now: () => clock, log: () => {} });
    await sup4.start();
    const launched = children.length;
    for (let i = 1; i <= 3; i++) {
      const before = children.length;
      children.at(-1)?.exit(1);
      if (i < 3) await until(() => children.length === before + 1, `restart ${i}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual([children.length, sup4.state.good, sup4.state.previousGood, children.some((c) => c.sha === "old")], [launched + 2, "new", "old", false]);
    await sup4.stop();

    // Regression caught: a deploy that reaches only the panel's pages restarted the main process and cut its running turns.
    // The web process is the fake child "<sha>@web", active as soon as it is launched.
    const sdir5 = await mkdtemp(join(tmp, "sup-web-"));
    unhealthy.clear();
    const webOnly = new Set(["w1", "w2"]);
    let webAt: string | undefined;
    const launchWeb = (dir: string) => {
      const child = launch(`${dir}@web`);
      child.send({ type: "activate" });
      return child;
    };
    const last = (sha: string) => children.findLast((c) => c.sha === sha) as Fake;
    const mainChild = () => children.findLast((c) => !c.sha.endsWith("@web")) as Fake;
    const sup5 = new Supervisor({
      dataDir: sdir5, repo: "/repo", node: "node", run, launch, launchWeb,
      unitsChanged: async (_from, to) => (webOnly.has(to.split("/").at(-1) ?? "") ? "web" : "all"),
      healthy: async (port) => !unhealthy.has(portSha.get(port) ?? ""),
      setTarget: (port) => void log.push(`target:${port}`),
      setWebTarget: (port) => void (webAt = port === undefined ? undefined : portSha.get(port)),
      logTail: () => "", sleep: async (ms) => { clock += ms; await new Promise((resolve) => setImmediate(resolve)); }, now: () => clock, log: () => {},
    });
    await sup5.start();
    await until(() => webAt === "aaa@web", "the first start serves the web process too");
    await sup5.deploy({ sha: "m1", reason: "main code changed" });
    assert.deepEqual([webAt, last("aaa@web").signals, sup5.state.good, sup5.state.previousGood], ["m1@web", ["SIGTERM"], "m1", "aaa"]);
    const kept = mainChild();
    log.length = 0;
    await sup5.deploy({ sha: "w1", reason: "pages only" });
    assert.deepEqual([kept.sha, kept.signals, mainChild() === kept, log.filter((e) => /^(drain|exitmsg|target|exit):/.test(e) && !e.includes("@web"))], ["m1", [], true, []]);
    // The main child is told the new build, so open pages reload; the version it falls back to is still another main version.
    assert.deepEqual([webAt, log.includes("told:m1:build of w1@web"), sup5.state.good, sup5.state.current, sup5.state.previousGood, sup5.state.lastDeploy?.result], ["w1@web", true, "w1", "w1", "aaa", "ok"]);
    // Regression caught: a prompts-only deploy that leaves the main child running never reaches it.
    assert.deepEqual(log.filter((e) => e.startsWith("prompts:")), ["prompts:m1:w1/config"]);
    // A web process that does not serve is refused with nothing running touched, for a change of the main code as well.
    for (const sha of ["w2", "m2"]) {
      unhealthy.add(`${sha}@web`);
      await sup5.deploy({ sha, reason: "pages broken" });
      assert.deepEqual([webAt, last(`${sha}@web`).signals, mainChild() === kept, sup5.state.good, sup5.state.lastDeploy?.stage], ["w1@web", ["SIGKILL"], true, "w1", "web"], sha);
    }
    // It dies: the main process serves the pages (no web target, no build of another) until it is back.
    log.length = 0;
    last("w1@web").exit(1);
    await until(() => log.includes("told:m1:null") && log.at(-1) === "told:m1:build of w1@web", "the web process is started again");
    assert.deepEqual([webAt, mainChild() === kept], ["w1@web", true]);
    // The main code crash-loops after a pages-only deploy: it goes back to other main code, with that version's pages.
    for (let i = 1; i <= 3; i++) {
      const before = mainChild();
      before.exit(1);
      await until(() => mainChild() !== before, `main restart ${i}`);
    }
    await until(() => sup5.state.good === "aaa" && webAt === "aaa@web", "the fallback runs with its own pages");
    assert.equal(mainChild().sha, "aaa");
    await sup5.stop();
    assert.deepEqual([webAt, last("aaa@web").signals], [undefined, ["SIGTERM"]]);
  }

  // bv1. Regression caught: a change the main process runs (or that no import graph shows: config, dependencies, the
  // supervisor) is taken for a pages-only one and never reaches the running process; or the app's own files are not, and the
  // panel's every tweak restarts everything.
  {
    const root = fileURLToPath(new URL("../..", import.meta.url));
    const units = (...changed: string[]) => unitsChanged(root, root, changed);
    for (const files of [["src/panel/app/main.tsx"], ["src/panel/app/api.ts", "scripts/checks/panel.ts", "docs/x.md"], ["src/panel/web.ts", "src/panel/pages.ts", "src/panel/bundle.ts"], ["src/panel/page.ts"], ["src/panel/confirm-client.ts", "src/panel/surface-client.ts"], ["scripts/checks/deploy.ts"], ["config/agent-thread.md", "config/prompt-budget.json"], ["config/models/gemini.md", "src/panel/page.ts"]]) assert.equal(await units(...files), "web", files.join());
    for (const files of [["src/main.ts"], ["src/panel/panel.ts"], ["src/panel/app/main.tsx", "src/threads/tools.ts"], ["config/agent-thread.md", "src/threads/tools.ts"], ["config/new.json"],["package.json"], ["pnpm-lock.yaml"], ["src/supervisor/supervisor.ts"], ["scripts/check.ts"], ["src/config/secrets.ts"], []]) assert.equal(await units(...files), "all", files.join());
    const old = await mkdtemp(join(tmp, "units-old-"));
    assert.equal(await unitsChanged(old, root, ["src/panel/app/main.tsx"]), "all"); // a release from before the web process
    await mkdir(join(old, "src", "panel"), { recursive: true });
    await writeFile(join(old, "src", "panel", "web.ts"), "");
    await mkdir(join(old, "src", "panel", "app"), { recursive: true });
    await writeFile(join(old, "src", "panel", "app", "main.tsx"), "");
    await writeFile(join(old, "src", "main.ts"), "");
    assert.equal(await unitsChanged(old, root, ["config/agent-thread.md"]), "all"); // one whose main process reads prompts only from its own release

    // Every reader follows the release it was told of; a prompt the user overrides in settings.json stays where it is.
    const next = await mkdtemp(join(tmp, "prompts-next-"));
    await mkdir(join(next, "models"));
    await writeFile(join(next, "agent-thread.md"), "NEXT BASE");
    await writeFile(join(next, "models", "gemini.md"), "NEXT GEMINI");
    await writeFile(join(next, "event-guides.md"), "## backup.failed\nNEXT GUIDE\n");
    const own = join(next, "own.md");
    await writeFile(own, "OWN");
    const catalog = new AgentCatalog({ dir: join(next, "agents") });
    const base = join(root, "config", "agent-thread.md");
    const before = catalog.resolve("gemini-app", base).systemPrompt;
    usePrompts(next);
    try {
      assert.equal(catalog.resolve("gemini-app", base).systemPrompt, "NEXT BASE\n\nNEXT GEMINI\n");
      assert.match(eventGuides({ type: "backup.failed" }, new Set()), /NEXT GUIDE/);
      assert.equal(livePrompt(own), own);
    } finally {
      usePrompts(join(root, "config"));
    }
    assert.equal(catalog.resolve("gemini-app", base).systemPrompt, before);
  }

  // bv2. The proxy holds a request during a handover gap and forwards it once a target exists.
  {
    const seenHosts: (string | undefined)[] = [];
    const upstream = createServer((req, res) => { seenHosts.push(req.headers.host); res.end(`upstream:${req.url}`); });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upPort = (upstream.address() as { port: number }).port;
    const proxy = await startProxy({ port: 0, holdMs: 5_000 });
    let settled = false;
    const pending = fetch(`http://127.0.0.1:${proxy.port}/hello`).then(async (r) => { settled = true; return [r.status, await r.text()] as const; });
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(settled, false); // held, not refused and not 5xx
    assert.equal(seenHosts.length, 0);
    proxy.setTarget(upPort);
    assert.deepEqual(await pending, [200, "upstream:/hello"]);
    assert.equal(seenHosts[0], `127.0.0.1:${upPort}`);
    // Regression caught: the proxy rewrites Host to the upstream's, so a DNS-rebinding request (foreign Host) was forwarded.
    const viaHost = (host: string) => new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port: proxy.port, path: "/x", headers: { host } }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on("error", reject);
      req.end();
    });
    assert.deepEqual([await viaHost("evil.example"), await viaHost(`127.0.0.1:${proxy.port}`)], [403, 200]);
    // Pages go to the web process, even while the main one is being replaced; data and logins never do.
    const web = createServer((req, res) => void res.end(`web:${req.url}`));
    await new Promise<void>((resolve) => web.listen(0, "127.0.0.1", resolve));
    proxy.setWebTarget((web.address() as { port: number }).port);
    const read = async (path: string, init?: RequestInit) => (await fetch(`http://127.0.0.1:${proxy.port}${path}`, init)).text();
    for (const path of ["/", "/threads/x", "/app.js"]) assert.equal(await read(path), `web:${path}`);
    for (const path of ["/api/state", "/?token=t", "/?login=c", "/healthz"]) assert.equal(await read(path), `upstream:${path}`);
    assert.equal(await read("/", { method: "POST", body: "x" }), "upstream:/");
    // Regression caught: a request line that is no URL threw inside the proxy, which would take the supervisor down.
    const odd = await new Promise<number | undefined>((resolve, reject) => httpRequest({ host: "127.0.0.1", port: proxy.port, path: "//", headers: { host: `127.0.0.1:${proxy.port}` } }, (res) => { res.resume(); resolve(res.statusCode); }).on("error", reject).end());
    assert.equal(odd, 200);
    proxy.setTarget(undefined);
    assert.equal(await read("/status"), "web:/status");
    proxy.setTarget(upPort);
    // The web process is gone before anyone noticed: the main one answers with its own copy.
    await new Promise<void>((resolve) => { web.closeAllConnections(); web.close(() => resolve()); });
    assert.equal(await read("/status"), "upstream:/status");
    proxy.setTarget(undefined);
    const shortProxy = await startProxy({ port: 0, holdMs: 100 });
    assert.equal((await fetch(`http://127.0.0.1:${shortProxy.port}/`)).status, 503); // gives up only after holdMs
    await shortProxy.close();
    await proxy.close();
    await new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); });
  }

  // bv2s. Regression caught: a stream open when a deploy replaced the child stayed open on the browser's side with nothing
  // behind it, so the panel neither reconnected nor got that connection back (a browser has six).
  {
    const streaming = createServer((_req, res) => void res.writeHead(200, { "content-type": "text/event-stream" }).write("data: a\n\n"));
    await new Promise<void>((resolve) => streaming.listen(0, "127.0.0.1", resolve));
    const proxy = await startProxy({ port: 0 });
    proxy.setTarget((streaming.address() as { port: number }).port);
    const reader = ((await fetch(`http://127.0.0.1:${proxy.port}/api/stream`)).body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    streaming.closeAllConnections();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const end = await Promise.race([reader.read().then(() => "ended", () => "cut"), new Promise<string>((resolve) => { timer = setTimeout(() => resolve("open"), 3_000); })]);
    clearTimeout(timer);
    assert.equal(end, "cut");
    await proxy.close();
    await new Promise<void>((resolve) => streaming.close(() => resolve()));
  }

  // bv2u. Regression caught: a user's chat message the router cannot place is parked in Unspecified (and goes unanswered) instead of opening a new thread; other events still park.
  {
    const dir = await mkdtemp(join(tmp, "chat-unparked-"));
    const seenU: Event[] = [];
    const o = new Orchestrator({ router: new ScriptedRouter(() => "Unspecified"), interfaces: () => [], threadHandler: { name: "threads", receive(e) { seenU.push(e); } }, unspecifiedFile: join(dir, "u.jsonl"), dataDir: dir, log: (m) => logs.push(m) });
    o.start();
    o.submit("TelegramDM", { type: "telegram.message", payload: { text: "그거 어떻게 됐어" } });
    o.submit("check", { type: "mystery", payload: "x" });
    await o.idle();
    assert.deepEqual(seenU.map((e) => e.type), ["telegram.message"]);
    assert.ok(seenU[0]?.threadId !== undefined && o.threads.has(seenU[0].threadId));
    assert.deepEqual(o.inbox().map((p) => p.event.type), ["mystery"]);
    await o.stop();
  }

  // bv2v. Regression caught: a one-shot question (/rqq) the main session answered alone ran no worker turn, so nothing called exit and the thread stayed open forever.
  {
    const dir = await mkdtemp(join(tmp, "oneshot-front-"));
    const seenV: Event[] = [];
    const o = new Orchestrator({ router: new ScriptedRouter(({ state }) => (state.type === "discord.message" ? "새 스레드" : "Null")), interfaces: () => [], threadHandler: { name: "threads", receive(e) { seenV.push(e); } }, front: async () => ({ reply: "응", react: "", forward: false, stop: false }), unspecifiedFile: join(dir, "u.jsonl"), dataDir: dir, log: (m) => logs.push(m) });
    o.start();
    o.submit("DiscordDM", { type: "discord.message", payload: { text: "테스트 질문", oneShot: true } });
    o.submit("DiscordDM", { type: "discord.message", payload: { text: "그냥 대화" } });
    await o.idle();
    assert.equal(seenV.length, 0);
    const open = o.threads.list();
    assert.equal(open.length, 1, "only the ordinary conversation stays open");
    await o.stop();
  }

  // bv2v2. Regression caught: after a restart cut a worker's turn, the main session answered the redelivered message again,
  // and could settle it there, so the cut work was dropped.
  {
    const dir = await mkdtemp(join(tmp, "front-redelivery-"));
    const attempts: number[] = [];
    let fronts = 0;
    const mkF = () => new Orchestrator({
      router: new ScriptedRouter(({ state }) => (state.type === "telegram.message" ? "새 스레드" : "Null")),
      interfaces: () => [],
      threadHandler: { name: "threads", async receive(_e, ctx) { attempts.push(ctx.attempt); if (ctx.attempt === 1) await new Promise(() => {}); } },
      front: async () => ({ reply: "", react: "", forward: ++fronts === 1, stop: false }),
      unspecifiedFile: join(dir, "u.jsonl"),
      dataDir: dir,
      log: (m) => logs.push(m),
    });
    const cutOff = mkF();
    cutOff.start();
    cutOff.submit("TelegramDM", { type: "telegram.message", payload: { text: "일 해 줘" } });
    for (let i = 0; i < 500 && attempts.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    const again = mkF();
    again.start();
    await again.idle();
    assert.deepEqual([attempts, fronts], [[1, 2], 1], "the redelivered message goes straight to the worker");
    await again.stop();
  }

  // bv2w. Regression caught: a side question (btw) the main session could not answer alone was steered into the running
  // turn, interrupting the work; it must be answered beside the turn, and still reach the turn when no aside answers it.
  for (const answered of [true, false]) {
    const dir = await mkdtemp(join(tmp, "btw-aside-"));
    const seenW: string[] = [];
    const asked: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const o = new Orchestrator({
      router: new ScriptedRouter(({ state, criteria }) => (state.type === "telegram.message" ? (Object.keys(criteria).find((l) => l.startsWith("thread:")) ?? "새 스레드") : "Null")),
      interfaces: () => [],
      threadHandler: {
        name: "threads",
        async receive(e) {
          seenW.push(String((e.payload as { text?: unknown }).text));
          if (seenW.length === 1) await held;
        },
        async aside(_threadId, question) {
          asked.push(question);
          return answered ? "PR 123이야." : undefined;
        },
      },
      front: async ({ message }) => (message === "그 PR 몇 번이야?" ? { reply: "", react: "👀", forward: true, stop: false, btw: true } : { reply: "", react: "", forward: true, stop: false }),
      unspecifiedFile: join(dir, "u.jsonl"),
      dataDir: dir,
      log: (m) => logs.push(m),
    });
    o.start();
    const first = o.submit("TelegramDM", { type: "telegram.message", payload: { text: "일 해 줘" } });
    for (let i = 0; i < 500 && seenW.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    o.submit("TelegramDM", { type: "telegram.message", payload: { text: "그 PR 몇 번이야?" } });
    for (let i = 0; i < 300 && asked.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    await o.idle();
    assert.equal(asked.length, 1, `btw asks the aside while the turn runs (first ${first.id})`);
    assert.deepEqual(seenW, answered ? ["일 해 줘"] : ["일 해 줘", "그 PR 몇 번이야?"], answered ? "an answered btw never reaches the turn" : "an unanswered btw still reaches the turn");
    await o.stop();
  }

  // bv2x. Regression caught: the main session was given no clock and undated lines, so it told the user to go to a meeting
  // that was already over.
  {
    const dir = await mkdtemp(join(tmp, "front-clock-"));
    const given: { status: string; recent: string }[] = [];
    const o = new Orchestrator({
      router: new ScriptedRouter(({ state }) => (state.type === "telegram.message" ? "새 스레드" : "Null")),
      interfaces: () => [],
      threadHandler: { name: "threads", receive() {} },
      transcript: { record() {}, search: () => [{ at: "2026-01-02T07:46:00.000Z", direction: "in", type: "telegram.message", text: "이따 미팅" }] },
      front: async ({ status, recent }) => { given.push({ status, recent }); return { reply: "", react: "", forward: true, stop: false }; },
      unspecifiedFile: join(dir, "u.jsonl"),
      dataDir: dir,
      log: (m) => logs.push(m),
    });
    o.start();
    o.submit("TelegramDM", { type: "telegram.message", payload: { text: "배달 막혔어" } });
    await o.idle();
    assert.match(given[0]?.status ?? "", /^현재 시각: \d{4}-\d\d-\d\d \d\d:\d\d KST\n/);
    assert.match(given[0]?.recent ?? "", /2026-01-02 16:46 KST \[telegram\.message\] 이따 미팅/);
    await o.stop();
  }

  // bv3. An event submitted while the orchestrator drains is journaled, not dispatched, and a new process replays it.
  {
    const dir = await mkdtemp(join(tmp, "drain-replay-"));
    const mkD = () => new Orchestrator({ router: new ScriptedRouter(() => "Unspecified"), interfaces: () => [], threadHandler: { name: "threads", receive() {} }, unspecifiedFile: join(dir, "u.jsonl"), dataDir: dir, log: (m) => logs.push(m) });
    const old = mkD();
    old.start();
    await old.drain();
    const during = old.submit("check", { type: "mystery", payload: "late" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(old.inbox().length, 0); // the draining process did not handle it
    const next = mkD();
    next.start();
    await next.idle();
    assert.deepEqual(next.inbox().map((p) => p.event.id), [during.id]);
  }

  // bwc. Regression caught: self_check runs the probe (the live wiring) in a worktree, skips the check script after a clean
  // typecheck, or hides which stage failed.
  {
    const ran: string[] = [];
    const fake = (fail?: string): Runner => async (command, args) => {
      const name = args.includes("--noEmit") ? "typecheck" : args.includes("--probe") ? "probe" : "check";
      ran.push(name === "check" ? args.join(" ") : name);
      return name === fail ? { code: 1, output: `${command} broke` } : { code: 0, output: "" };
    };
    assert.deepEqual(await selfCheck(fake(), "node", "/wt", undefined), { ok: true, stages: ["typecheck", "check"] });
    assert.deepEqual(ran, ["typecheck", "scripts/check.ts"]);
    // Regression caught: it ran every check file whatever the change, where the gate runs only those the change reaches.
    const failed = await selfCheck(fake("check"), "node", "/wt", "good1");
    assert.equal(ran.at(-1), "scripts/check.ts --since good1");
    assert.equal(failed.ok ? "" : failed.stage, "check");
    assert.ok(!failed.ok && failed.reason.includes("node broke"));
    // Regression caught: a pass that took minutes did not say which check files ran or how long each took.
    const line = "check: 2/2 files passed in 9.0s (1 changed file(s) reach 2/30 check files; a 8.0s, b 1.0s)";
    const passed = await selfCheck(async (_command, args) => ({ code: 0, output: args[0] === "scripts/check.ts" ? `noise\n${line}\n` : "" }), "node", "/wt", "good1");
    assert.equal(passed.ok ? passed.ran : "", line);
  }

  // bwc4. mcpcli (code_run's command line over its read tools): ls and search list one line per tool, --help shows the
  // options from the schema, a spaced name finds the underscored tool, option values get their field's type, and | filters
  // cut the text before it reaches the model; a wrong command says what would work.
  {
    const { createMcpCli, words, stages } = await import("../../src/sandbox/mcpcli.ts");
    const { z } = await import("zod");
    const got: unknown[] = [];
    const mcp = createMcpCli([
      { name: "jira_search", description: "Search Jira with JQL. Long tail.", schema: z.toJSONSchema(z.object({ jql: z.string().describe("the query"), max: z.number().optional() })), call: async (a) => (got.push(a), "A-1 bug one\nA-2 feature\nA-3 Bug two") },
      { name: "recall", description: "Look things up.", schema: z.toJSONSchema(z.object({ query: z.string().optional() })), call: async () => '{"items":[{"id":1},{"id":2}]}' },
    ]);
    assert.deepEqual(words(`a 'b c' "d\\"e" f\\ g`), ["a", "b c", 'd"e', "f g"]);
    assert.deepEqual(stages(`x --q 'a|b' | grep y`), ["x --q 'a|b'", "grep y"]);
    assert.match(await mcp("ls"), /^jira search\s+Search Jira with JQL\.$/m);
    assert.equal((await mcp("search jql")).split("\n").length, 1);
    const manual = await mcp("jira search --help");
    assert.ok(manual.includes("--jql <string> (required)  the query") && manual.includes("--max <number>"), manual);
    assert.equal(await mcp("jira search --jql 'project = A' --max 2 | grep -i bug | head 1"), "A-1 bug one");
    assert.deepEqual(got.at(-1), { jql: "project = A", max: 2 });
    assert.equal(await mcp(`jira_search {"jql":"x"} | wc -l`), "3");
    assert.equal(await mcp("recall | jq .items[].id"), "[\n 1,\n 2\n]");
    await assert.rejects(mcp("jira search --nope 1"), /no option --nope/);
    await assert.rejects(mcp("nothing here"), /mcp\('ls'\)/);

    // The mcp tool, every connected server behind one definition. Regression caught: each remote tool put its own name in
    // every session's tool list; a work-only chat read the personal servers' names or called them; a destructive call
    // typed as a command line went around the intent guard; the <server>__<tool> names skills and notes use stopped working.
    {
      const { toolCatalog } = await import("../../src/threads/tools.ts");
      const calls: { name: string; args: unknown }[] = [];
      const event = { type: "object" as const, properties: { title: { type: "string" }, count: { type: "integer" }, when: { type: "object", properties: { start: { type: "string" } } } }, required: ["title"] };
      const tool = (name: string, description: string, inputSchema: { type: "object" } = { type: "object" }) => ({ name, description, inputSchema });
      const remote = {
        serverNames: () => ["executor", "fastmail", "down"],
        listTools: async () => [tool("executor__parallel", "Search the web."), tool("fastmail__create_event", "Create an event. More.", event), tool("fastmail__delete_email", "Delete mail.", { type: "object", properties: { id: { type: "string" } } } as { type: "object" })],
        callTool: async (name: string, args: Record<string, unknown> | undefined) => {
          calls.push({ name, args });
          if (name === "executor__parallel") return { content: [{ type: "image", data: "AA", mimeType: "image/png" }] };
          return args?.["title"] === "bad" ? { isError: true, content: [{ type: "text", text: "no such calendar" }] } : { content: [{ type: "text", text: "one\ntwo" }] };
        },
      };
      let verdict = "injected";
      const deps = { hub: remote, intent: async () => ({ ok: verdict === "asked", verdict }) };
      const offered = (tools: object, extra: object = {}) => toolCatalog({ tools: tools as never, deps, threadId: "t", ...extra }).find((t) => t.name === "mcp");
      const run = async (line: string, input?: object, tools: object = {}) => offered(tools)!.run({ line, ...(input === undefined ? {} : { input }) }) as Promise<string>;
      assert.match(await run("ls"), /^executor\/ 1 tools: parallel\nfastmail\/ 2 tools: create_event, delete_email\ndown\/ 0 tools/);
      assert.match(await run("ls fastmail/"), /^fastmail create_event Create an event\.$/m);
      assert.match(await run("ls down"), /not logged in/);
      await assert.rejects(run("ls nope"), /no server "nope"/);
      // Regression caught: `fastmail --help` was "no tool", and a wrong tool name in a server did not say the right ones.
      for (const line of ["fastmail --help", "fastmail", "fastmail/"]) assert.match(await run(line), /^fastmail create_event Create an event\.$/m, line);
      await assert.rejects(run("fastmail make_event --title x"), /no tool "make_event" in fastmail: create_event, delete_email/);
      await assert.rejects(run("nope --help"), /no tool "nope --help"/);
      assert.match(await run("search web"), /^executor parallel/);
      const eventHelp = await run("fastmail create_event --help");
      assert.ok(eventHelp.includes("--title <string> (required)") && eventHelp.includes('"start"'), eventHelp);
      assert.equal(calls.length, 0); // reading about tools calls none
      assert.equal(await run("fastmail create_event --title 'a b' --count 2 | tail 1"), "two");
      assert.deepEqual(calls.at(-1), { name: "fastmail__create_event", args: { title: "a b", count: 2 } });
      for (const typed of ["fastmail__create_event", "mcp__rhobot-hub__fastmail__create_event", "fastmail/create_event"]) {
        await run(typed, { title: "x", when: { start: "9" } });
        assert.deepEqual(calls.at(-1), { name: "fastmail__create_event", args: { title: "x", when: { start: "9" } } }, typed);
      }
      await assert.rejects(run("fastmail create_event --title bad"), /no such calendar/);
      assert.deepEqual((await run("executor parallel") as unknown as { parts: unknown[] }).parts, [{ type: "image", data: "AA", mimeType: "image/png" }]);
      const before = calls.length;
      // Regression caught: the credential gate skipped the mcp tool, so a token could go into a remote file, mail or event.
      const token = `ghp_${"a".repeat(36)}`;
      await assert.rejects(run("fastmail create_event", { title: "x", when: { start: `key\n${token}` } }), /credential gate/);
      await assert.rejects(run(`fastmail create_event --title ${token}`), /credential gate/);
      for (const line of ["fastmail delete_email --id m1", 'fastmail__delete_email {"id":"m1"}']) await assert.rejects(run(line), /intent guard \(injected\)/);
      assert.equal(calls.length, before);
      const unguarded = toolCatalog({ tools: {} as never, deps: { hub: remote }, threadId: "t" }).find((t) => t.name === "mcp")!;
      await assert.rejects(Promise.resolve(unguarded.run({ line: "fastmail delete_email --id m1" })), /held/);
      verdict = "asked";
      assert.equal(await run("fastmail delete_email --id m1 | wc -l"), "2");
      const work = { work: true };
      assert.ok(!offered(work)!.description.includes("fastmail"));
      assert.ok(!(await run("ls", undefined, work)).includes("fastmail"));
      await assert.rejects(run("fastmail create_event --title x", undefined, work), /no tool/);
      assert.equal(offered({ guest: true }), undefined);
      assert.equal(offered({}, { groups: ["jira"] }), undefined);

      // Regression caught: `grep jira` was "no tool", `search jira` answered with nothing, and rhobot's own Jira tools were
      // in no directory; a guarded or refused tool must stay so when typed here.
      const jql: string[] = [], posted: string[] = [];
      const jira = { reads: { search: async (q: string) => (jql.push(q), "A-1 bug\nA-2 task"), commentAdd: async (k: string) => (posted.push(k), "ok") }, flow: {}, edit: {} };
      verdict = "injected";
      const withJira = (tools: object = {}) => {
        const t = toolCatalog({ tools: tools as never, deps: { ...deps, jira } as never, threadId: "t" }).find((x) => x.name === "mcp")!;
        return (line: string) => Promise.resolve(t.run({ line })) as Promise<string>;
      };
      const own = withJira();
      assert.match(await own("ls"), /^jira\/ \d+ tools: search, show/m);
      assert.match(await own("grep jira"), /^jira search\s+Run a JQL query/m);
      assert.match(await own("search jql"), /^jira search/m);
      assert.match(await own("jira search --help"), /--jql <string> \(required\)/);
      assert.equal(await own("jira search --jql 'project = A' | grep -i BUG"), "A-1 bug");
      assert.equal(await own("jira_search --jql x | wc -l"), "2");
      assert.deepEqual(jql, ["project = A", "x"]);
      await assert.rejects(own("jira comment_add --key A-1 --text hi"), /intent guard/);
      await assert.rejects(withJira({ readOnly: "a fork" })("jira comment_add --key A-1 --text hi"), /refused/);
      assert.deepEqual(posted, []);
      assert.match(await own("grep nothing-like-this"), /^no tool matches/);
      assert.match(await own("search nothing-like-this"), /^no tool matches/);
      assert.equal(await own("search nothing-like-this | wc -l"), "0");
    }
  }

  // bwc3. Regression caught: Slack read methods (conversations.replies for a linked message or thread context) got a JSON
  // body and answered invalid_arguments, which the context reads swallowed; plain arguments go as form fields.
  {
    const read = slackBody({ channel: "C1", ts: "1797394048.410839", limit: 50, cursor: undefined });
    assert.equal(read.headers["Content-Type"], "application/x-www-form-urlencoded");
    assert.equal(read.body, "channel=C1&ts=1797394048.410839&limit=50");
    const post = slackBody({ channel: "C1", blocks: [{ type: "section" }] });
    assert.ok(post.headers["Content-Type"]?.startsWith("application/json") && JSON.parse(post.body).blocks.length === 1);
  }

  // bwc2. Regression caught: every release re-typechecks the whole tree from scratch (no incremental state, nothing carried
  // over from the running release), and a deploy outcome does not say which stage took the time.
  {
    const seen: string[][] = [];
    const timings: Record<string, number> = {};
    const run: Runner = async (_command, args) => (seen.push(args), { code: 0, output: "" });
    assert.deepEqual(await deployGate(run, "node", "/rel", ["typecheck", "check"], [], timings), { ok: true });
    const tsc = seen.find((a) => a.includes("--noEmit")) ?? [];
    assert.ok(tsc.includes("--incremental") && tsc[tsc.indexOf("--tsBuildInfoFile") + 1] === TS_BUILD_INFO, "typecheck keeps incremental state in the checkout");
    assert.deepEqual(Object.keys(timings).sort(), ["check", "gate", "typecheck"]); // gate: the whole gate's wall time
    // The check stage gets the running good version as its base (only the check files the change reaches run), none without one.
    assert.deepEqual(seen.find((a) => a[0] === "scripts/check.ts"), ["scripts/check.ts"]);
    seen.length = 0;
    await deployGate(run, "node", "/rel", ["check"], ["abc123"]);
    assert.deepEqual(seen.find((a) => a[0] === "scripts/check.ts"), ["scripts/check.ts", "--since", "abc123"]);
    const dir = await mkdtemp(join(tmp, "bwc2-"));
    const [from, to] = [join(dir, "good"), join(dir, "next")];
    await mkdir(from);
    await mkdir(to);
    seedBuildInfo(from, to); // nothing to seed: no file, no throw
    assert.ok(!existsSync(join(to, TS_BUILD_INFO)));
    await writeFile(join(from, TS_BUILD_INFO), "good");
    seedBuildInfo(from, to);
    assert.equal(await readFile(join(to, TS_BUILD_INFO), "utf8"), "good");
    await writeFile(join(from, TS_BUILD_INFO), "newer");
    seedBuildInfo(from, to); // the release's own state is never overwritten
    assert.equal(await readFile(join(to, TS_BUILD_INFO), "utf8"), "good");
  }

  passed = true;
} finally {
  await finish(passed);
}
