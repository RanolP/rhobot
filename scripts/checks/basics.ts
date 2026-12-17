// Checks: basics. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { resultParts, toParts } from "../../src/media/desktop.ts";
import { ffBinary, HYPERFRAMES_SPEC, projectPathProblem } from "../../src/media/video.ts";
import { WRANGLER_SPEC } from "../../src/relay/deploy.ts";
import { appTokenMismatch, socketAppId } from "../../src/interfaces/slack.ts";
import { readFileSync as readWorkspaceFile } from "node:fs";
import { discoverFeed } from "../../src/sources/watch.ts";
import { finish } from "./fixture.ts";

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

  // video_render writes extra project files only inside its temp project.
  assert.equal(projectPathProblem("compositions/intro.html"), undefined);
  assert.ok(projectPathProblem("../escape.html"));
  assert.ok(projectPathProblem("a/../../escape.html"));
  assert.ok(projectPathProblem("/etc/passwd"));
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
