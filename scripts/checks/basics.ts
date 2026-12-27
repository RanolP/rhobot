// Checks: basics. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { resultParts, toParts } from "../../src/media/desktop.ts";
import { ffBinary, HYPERFRAMES_SPEC, projectPathProblem, snapshotPaths } from "../../src/media/video.ts";
import { WRANGLER_SPEC } from "../../src/relay/deploy.ts";
import { appTokenMismatch, socketAppId } from "../../src/interfaces/slack.ts";
import { readFileSync as readWorkspaceFile } from "node:fs";
import { discoverFeed } from "../../src/sources/watch.ts";
import { finish } from "../check-light.ts";

let passed = false;
try {
  // cua tool: CuaDriver's MCP content keeps its text and images; unknown blocks become a note, not a crash.
  assert.deepEqual(toParts([{ type: "text", text: "ok" }, { type: "image", data: "AAA", mimeType: "image/png" }, { type: "resource" }]), [
    { type: "text", text: "ok" },
    { type: "image", data: "AAA", mimeType: "image/png" },
    { type: "text", text: "[resource block]" },
  ]);
  // cua tool: ids that only live in structuredContent (a bound browser's tab_id) reach the caller.
  assert.ok(resultParts([{ type: "text", text: "bound target bt-1 with 1 tab(s)" }], { target_id: "bt-1", tabs: [{ tab_id: "t-9" }] }).some((p) => p.type === "text" && p.text.includes("t-9")));
  assert.deepEqual(resultParts([{ type: "text", text: "ok" }], undefined), [{ type: "text", text: "ok" }]);
  // react's message id: its JSON schema is a plain string so the tool client never parses a Discord snowflake into an
  // unsafe integer; Telegram ids still arrive as numbers.
  {
    const { toolCatalog } = await import("../../src/threads/tools.ts");
    const { z } = await import("zod");
    const reacted: unknown[] = [];
    const tools = { react: async (id: unknown) => void reacted.push(id) } as unknown as import("../../src/threads/agent-thread.ts").AgentTools;
    const react = toolCatalog({ tools, deps: {} }).find((t) => t.name === "react");
    assert.ok(react, "react is offered");
    for (const io of ["input", "output"] as const) {
      const json = z.toJSONSchema(z.object(react.shape), { io }) as { properties: Record<string, { type?: string }> };
      assert.equal(json.properties["message_id"]?.type, "string", `react message_id is a plain string in ${io} schema`);
    }
    await react.run({ message_id: "1583130391517077524", emoji: "👌" });
    await react.run({ message_id: "4521", emoji: "👌" });
    await react.run({ message_id: 4521, emoji: "👌" });
    assert.deepEqual(reacted, ["1583130391517077524", 4521, 4521]);
  }
  // Packages fetched with npx at run time are pinned exactly: a floating spec (@latest, @4) runs whatever was just published.
  for (const spec of [HYPERFRAMES_SPEC, WRANGLER_SPEC]) assert.match(spec, /@\d+\.\d+\.\d+$/, `npx package must be pinned to an exact version: ${spec}`);
  // MCP servers are set by hand outside the source, so the hub's log names the ones a package runner fetches unpinned.
  {
    const { launchOf, McpHub } = await import("../../src/mcp/hub.ts");
    const of = (command: string, ...args: string[]) => launchOf({ command, args });
    assert.equal(launchOf({ url: "https://x.test/mcp?key=k" }), "http");
    assert.equal(of("/usr/bin/node", "server.js"), "stdio");
    assert.equal(of("/opt/bin/npx", "-y", "@scope/mcp"), "npx UNPINNED @scope/mcp");
    assert.equal(of("npx", "-y", "mcp@latest", "--key", "k"), "npx UNPINNED mcp@latest");
    assert.equal(of("npx", "mcp@4"), "npx UNPINNED mcp@4");
    assert.equal(of("npx", "--package=@scope/mcp@1.2.3", "serve"), "npx");
    assert.equal(of("pnpm", "dlx", "mcp@1.2.3-beta.1"), "pnpm dlx");
    assert.equal(of("uvx", "--python", "3.12", "--from", "mcp==1.4.0", "--with", "litellm", "serve"), "uvx UNPINNED litellm");
    assert.equal(of("uv", "tool", "run", "mcp>=1.4.0"), "uv tool run UNPINNED mcp>=1.4.0");
    const logs: string[] = [];
    const hub = new McpHub({ secret: async () => undefined, log: (m) => logs.push(m) });
    const set = { a: { url: "https://x.test/mcp" }, b: { command: "npx", args: ["mcp"] } };
    await hub.configure(set);
    await hub.configure({ ...set });
    assert.deepEqual(logs, ["mcp servers: a http; b npx UNPINNED mcp"]);
  }

  // video_render writes extra project files only inside its temp project.
  assert.equal(projectPathProblem("compositions/intro.html"), undefined);
  assert.ok(projectPathProblem("../escape.html"));
  assert.ok(projectPathProblem("a/../../escape.html"));
  assert.ok(projectPathProblem("/etc/passwd"));
  // Regression caught: the CLI saves each run's snapshots in a folder of its own, and the result listed none.
  assert.deepEqual(snapshotPaths("/p", { enabled: true, files: [".hyperframes/artifacts/snapshots/run-2/frame-00.png"] }), ["/p/.hyperframes/artifacts/snapshots/run-2/frame-00.png"]);
  assert.deepEqual(snapshotPaths("/p", undefined), []);
  // tts_batch: a made clip is never paid for twice, the budget holds across providers, and the key stays out of the ledger.
  {
    const { applyAliases, audioOf, planClip, ttsBatch, wavStats } = await import("../../src/media/tts.ts");
    {
      // 0.5 s silence, 1 s at half scale, 0.5 s silence; a streamed file declares more data than it holds.
      const wav = (declared: number, level: number) => {
        const b = Buffer.alloc(44 + 32000);
        b.write("RIFF", 0, "latin1"); b.write("WAVEfmt ", 8, "latin1"); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
        b.writeUInt32LE(8000, 24); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36, "latin1"); b.writeUInt32LE(declared, 40);
        for (let i = 4000; i < 12000; i++) b.writeInt16LE(i % 2 ? level : -level, 44 + i * 2);
        return b;
      };
      assert.deepEqual(wavStats(wav(32000, 16384)), { seconds: 2, rate: 8000, channels: 1, peak_db: -6.02, rms_db: -9.03, lead_s: 0.5, tail_s: 0.5 });
      const streamed = wavStats(wav(0xffffffff, 0));
      assert.ok(streamed.seconds === 2 && streamed.peak_db === -120 && streamed.lead_s === 2 && streamed.header !== undefined);
      assert.throws(() => wavStats(Buffer.alloc(100)), /not a WAV/);
    }
    const { mkdtemp, readFile, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    // The longest key wins at each place, and a replacement is not replaced again.
    assert.equal(applyAliases("明日、明日香が", [{ key: "明日", value: "みょうにち", type: "alias" }, { key: "明日香", value: "あすか", type: "alias" }]), "みょうにち、あすかが");
    const accent = { name: "x", text: "はしが見える。", dictionary: [{ key: "はしが", value: "ha1shi0ga0", type: "phoneme" as const }] };
    assert.ok("unsupported" in planClip("elevenlabs", accent) && !("unsupported" in planClip("fish", accent)));
    const chunk = Buffer.alloc(1200, 1).toString("base64");
    assert.equal(audioOf("seed", Buffer.from(`{"event":"ready"}\n{"event":"audio","audio":"${chunk}"}\n{"event":"final"}\n`)).length, 1200);
    assert.throws(() => audioOf("seed", Buffer.from(`{"event":"audio","audio":"${chunk}"}\n`)), /final/);

    const root = await mkdtemp(join(tmpdir(), "rhobot-tts-"));
    const dir = join(root, "t");
    try {
      let calls = 0, refuse = true, held: string | undefined, asked: unknown;
      const io = { dir, refusal: async (detail: unknown) => { asked = detail; return held; }, secret: async () => "SECRETKEY", fetch: (async () => { calls++; return refuse ? new Response("bad SECRETKEY", { status: 500 }) : new Response(Buffer.alloc(2000)); }) as unknown as typeof fetch };
      const clips = [{ name: "a", text: "あ" }, { name: "b", text: "い" }];
      const make = (provider: "fish" | "seed" = "fish") => ttsBatch({ set: "t", provider, voice: "v", takes: 2 }, io) as Promise<Record<string, unknown>>;
      const go = async (usd: number) => { await ttsBatch({ set: "t", approve: { usd, providers: ["fish"] } }, io); return make(); };
      await ttsBatch({ set: "t", clips }, io);
      // Regression caught: the agent alone decides what may be spent. No budget, a refused one or an unlisted provider sends nothing.
      await assert.rejects(make(), /approved no spending/);
      held = "held by the guard";
      await assert.rejects(go(1), /held by the guard/);
      await assert.rejects(make(), /approved no spending/);
      held = undefined;
      await ttsBatch({ set: "t", approve: { usd: 1, providers: ["fish"] } }, io);
      await assert.rejects(make("seed"), /approved no spending on seed/);
      assert.equal(calls, 0);
      // A second set is judged with the first one's budget in sight.
      await ttsBatch({ set: "u", clips, approve: { usd: 2, providers: ["fish"] } }, { ...io, dir: join(root, "u") });
      assert.match(JSON.stringify(asked), /"other_sets":\[\{"set":"t","usd":1/);
      // Without a guard, or when it cannot judge, the budget is held; a sleeping turn and a work term never get through.
      const { strictIntentRefusal } = await import("../../src/guard/intent.ts");
      assert.match((await strictIntentRefusal(undefined, "g", "tts_batch", {})) ?? "", /held/);
      assert.match((await strictIntentRefusal(async () => ({ ok: true, verdict: "error" }), "g", "tts_batch", {})) ?? "", /held/);
      assert.equal(await strictIntentRefusal(async () => ({ ok: true, verdict: "asked" }), "g", "tts_batch", {}), undefined);
      const { OUTWARD_TOOLS } = await import("../../src/threads/tools.ts");
      const { OUTBOUND_GATED, outsideWorkOffenders } = await import("../../src/guard/outbound.ts");
      assert.ok(OUTWARD_TOOLS.has("tts_batch") && OUTBOUND_GATED.has("tts_batch"));
      assert.equal(outsideWorkOffenders("tts_batch", { clips: [{ text: "ACME의 대본" }] }, ["acme"]).length, 1);
      assert.equal((await go(1))["failed"], 4);
      assert.ok(!(await readFile(join(dir, "fish", "ledger.jsonl"), "utf8")).includes("SECRETKEY"));
      refuse = false;
      calls = 0;
      // Each clip is 3 bytes at $15 per million: room for two of the four.
      const short = await go(0.0001);
      assert.deepEqual([short["ok"], short["left"], short["stopped"]], [2, 2, "budget"]);
      const rest = await go(1);
      assert.deepEqual([rest["ok"], rest["left"], calls], [2, 0, 4]);
      assert.equal((await go(1))["ok"], 0);
      assert.equal(calls, 4);
    } finally {
      await rm(root,{ recursive: true, force: true });
    }
  }
  // Slack: a bot token and app-level token from different apps connect but hear nothing; it is named in the log.
  assert.equal(socketAppId("wss://wss-primary.slack.com/link/?ticket=abc&app_id=A111"), "A111");
  assert.equal(appTokenMismatch("A111", "A111"), undefined);
  assert.match(appTokenMismatch("A222", "A111") ?? "", /A111.*A222/);
  // Sign in with ChatGPT: an identity with no API organization goes to platform's /org-setup, as the Codex CLI does.
  {
    const { orgSetupUrl } = await import("../../src/research/openai-signin.ts");
    const jwt = (auth: object) => `h.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": auth })).toString("base64url")}.s`;
    const id = jwt({ completed_platform_onboarding: false, is_org_owner: true });
    const u = new URL(orgSetupUrl(id, jwt({ chatgpt_plan_type: "plus" })));
    assert.equal(u.origin + u.pathname, "https://platform.openai.com/org-setup");
    assert.equal(u.searchParams.get("t"), id);
    assert.equal(u.searchParams.get("p"), "plus");
    assert.equal(u.searchParams.get("with_org"), "");
  }
  // Work-only Slack DMs reach the hub's executor server, never the personal mail/drive/calendar servers.
  {
    const { workHubTool } = await import("../../src/threads/guest.ts");
    assert.equal(workHubTool("executor__woong"), true);
    assert.equal(workHubTool("fastmail__search_email"), false);
    assert.equal(workHubTool("drive__read_file_content"), false);
  }
  // The real socket URL carries a hashed app_id; it must not read as a mismatch.
  assert.equal(appTokenMismatch("A0CS4EQDRFD", "385ef695bc8d838afd8df0a5d8e2179c89a52b367a2fe333329bf8cfcd9b9f71"), undefined);
  // pnpm-workspace.yaml: a failed install writes placeholder keys ("set this to true or false") that then
  // collide with real ones and break every deploy's install. Keys under allowBuilds are unique booleans.
  {
    const ws = readWorkspaceFile(new URL("../../pnpm-workspace.yaml", import.meta.url), "utf8");
    const block = ws.split(/\n(?=\S)/).find((s) => s.startsWith("allowBuilds:")) ?? "";
    const entries = block.split("\n").slice(1).filter((l) => /^\s+\S/.test(l) && !l.trim().startsWith("#")).map((l) => l.trim());
    const keys = entries.map((l) => l.replace(/:\s.*$/, ""));
    assert.equal(new Set(keys).size, keys.length, `pnpm-workspace.yaml allowBuilds has a duplicate key: ${keys.join(", ")}`);
    for (const l of entries) assert.match(l, /:\s*(true|false)$/, `pnpm-workspace.yaml allowBuilds value must be true or false: ${l}`);
  }
  // FFmpeg is named by path, never left to a PATH lookup that can hit a version-manager shim with no version set.
  assert.equal(ffBinary("ffmpeg", (p) => p === "/opt/homebrew/bin/ffmpeg", () => "/bundled/ffmpeg"), "/opt/homebrew/bin/ffmpeg");
  assert.equal(ffBinary("ffmpeg", () => false, () => "/bundled/ffmpeg"), "/bundled/ffmpeg");
  assert.ok(ffBinary("ffmpeg", () => false), "the bundled @ffmpeg-installer binary is installed for this platform");
  assert.ok(ffBinary("ffprobe", () => false), "the bundled @ffprobe-installer binary is installed for this platform");
  {
    // A page advertising both feeds is subscribed by its Atom one, whatever the order; RSS only when no Atom is offered.
    const both = `<link rel="alternate" type="application/rss+xml" href="/rss.xml"><link rel="alternate" type="application/atom+xml" href="/atom.xml">`;
    assert.equal(discoverFeed(both, "https://ex.test/blog/"), "https://ex.test/atom.xml");
    assert.equal(discoverFeed(`<link rel="alternate" type="application/rss+xml" href="feed">`, "https://ex.test/blog/"), "https://ex.test/blog/feed");
    // A sub-page advertising the whole site's feed (even Atom, even first) next to its own is subscribed by its own.
    const sub = `<link rel="alternate" type="application/atom+xml" href="https://blog.ex.test/feed/"><link rel="alternate" type="application/rss+xml" href="https://ex.test/changelog/feed/">`;
    assert.equal(discoverFeed(sub, "https://ex.test/changelog/"), "https://ex.test/changelog/feed/");
  }

  passed = true;
} finally {
  await finish(passed);
}
