import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * The environment of every Agent SDK run, here and in the small one-off callers (router, reviewer, critics), which need nothing
 * else of the agent thread. The one allowed environment use: the SDK reads the token only from its child process environment.
 *
 * DISABLE_TELEMETRY also turns off Claude Code's unrequested "Claude-drafted feedback" reports, which would otherwise spend
 * the subscription quota rhobot runs on (GeekNews 38510); an explicit value in rhobot's own environment still wins.
 *
 * CLAUDE_CODE_ATTRIBUTION_HEADER=0: Claude Code puts a per-session billing-header block first in the system prompt, ahead of
 * the static (global-scope) block, so no two sessions share a cache prefix (capture 2026-12-07: the static blocks hashed
 * alike across sessions, only that block differed). Static first, dynamic later: drop it.
 *
 * CLAUDE_CODE_SILENT_TURN_REMINDER=0: after a few responses without a text block Claude Code tells the model "The user hasn't
 * heard from you in a while … keep them updated". Here text never reaches the user and send_message, an MCP tool, does not
 * count as speaking, so every longer turn got it, against the prompt's rule to report results and not progress.
 */
export const sdkEnv = (oauthToken: string) => ({ DISABLE_TELEMETRY: "1", CLAUDE_CODE_ATTRIBUTION_HEADER: "0", CLAUDE_CODE_SILENT_TURN_REMINDER: "0", ...process.env, CLAUDE_CODE_OAUTH_TOKEN: oauthToken });
/** mtime:size of <config>/projects/<cwd with non-alphanumerics as "-">/<session>.jsonl; undefined when it is not there. */
export function transcriptStamp(sessionId: string, cwd: string, config = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude")): string | undefined {
  if (!/^[A-Za-z0-9-]+$/.test(sessionId)) return undefined;
  try {
    const s = statSync(join(config, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${sessionId}.jsonl`));
    return `stat:${s.mtimeMs}:${s.size}`;
  } catch {
    return undefined;
  }
}
