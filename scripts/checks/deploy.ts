// Checks: how the supervisor replaces the running version. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { readdirSync as listDir } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Runner } from "../../src/supervisor/releases.ts";
import { deliverOutcomes, readDeployHistory, writeDeployRequest, writeState, type DeployOutcome } from "../../src/supervisor/state.ts";
import { Supervisor, type Child, type ChildMessage } from "../../src/supervisor/supervisor.ts";
import { finish, tmp, until } from "../check-light.ts";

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
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); // the fakes answer at once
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








  passed = true;
} finally {
  await finish(passed);
}
