// Checks: code-permissions (what a code task's tools, environment and shell may reach). Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { CODE_SECRET_PATHS, CODE_TOOLCHAIN_PATHS, codeToolPermission, coderEnv, fixedWait, listableParents, progressLine, withShims } from "../../src/code/code-tasks.ts";
import { tmp, finish } from "../check-light.ts";

let passed = false;
try {
      assert.deepEqual(codeToolPermission("/w", "Edit", { file_path: "/w/src/a.ts" }).behavior, "allow");
      assert.deepEqual(codeToolPermission("/w", "Write", { file_path: "/etc/x" }).behavior, "deny");
      assert.deepEqual(codeToolPermission("/w", "Edit", { file_path: "/w/.git/config" }).behavior, "deny");
      assert.deepEqual(codeToolPermission("/w", "Bash", { command: "rm -rf /", dangerouslyDisableSandbox: true }).behavior, "deny", "an unsandboxed retry is refused");
      assert.deepEqual(codeToolPermission("/w", "Bash", { command: "T=$PWD/.tools; npm install --prefix $T/pnpm pnpm > $T/npm.log 2>&1" }).behavior, "allow", "a sandboxed command the SDK would not auto-run still runs inside the sandbox");
      // A code task waits for the end of a command, not for a guessed time; short polls of a condition and watchdogs pass.
      assert.deepEqual(["sleep 90; date -u; grep -c ok log", "npm test > log & sleep 100", "while true; do sleep 2m; done"].map(fixedWait), [90, 100, 120]);
      assert.deepEqual(["until [ -f done ]; do sleep 2; done", "(sleep 300; kill $pid) & npm test", "grep 'sleep 90' log", "echo sleep 90"].map(fixedWait), [undefined, undefined, undefined, undefined]);
      assert.equal(progressLine("reading\n진행: 하나 / 둘 / 셋\n진행: 테스트 통과 / 정리 중 / 없음\nthen"), "테스트 통과 / 정리 중 / 없음");
      assert.equal(progressLine("the 진행: label inside a sentence"), undefined);
      assert.deepEqual(coderEnv({ PATH: "/bin", HOME: "/h", LC_ALL: "C", CLAUDE_CODE_OAUTH_TOKEN: "t", CLAUDE_CODE_MESSAGING_TOKEN: "m", DATABASE_URL: "postgres://u:p@h", SENTRY_DSN: "x", NPM_TOKEN: "n", JAVA_HOME: "/j" }),
        { PATH: "/bin", HOME: "/h", LC_ALL: "C", CLAUDE_CODE_OAUTH_TOKEN: "t", JAVA_HOME: "/j" }, "code task env is an allowlist: innocuous-named credentials stay out");
      // Regression caught: a code task starts without the user's rc files, so a pnpm that only mise provides was "command not found".
      assert.equal(withShims("/usr/bin:/m/shims:/bin", "/m/shims"), "/m/shims:/usr/bin:/bin", "code task finds mise-pinned tools first");
      // Regression caught: the shims were in the child's PATH, but the system's zsh startup files set PATH anew, so the task's shell still had no pnpm.
      {
        const { execFileSync } = await import("node:child_process");
        const { taskZdotdir } = await import("../../src/code/code-tasks.ts");
        const env = { HOME: tmp, PATH: withShims("/usr/bin:/bin", "/m/sh ims"), ZDOTDIR: taskZdotdir(join(tmp, "zdotdir"), "/m/sh ims") };
        const path = execFileSync("/bin/zsh", ["-lc", 'source "$ZDOTDIR/.zshrc"; print -r -- "$PATH"'], { env, encoding: "utf8" }).trim();
        assert.equal(path.split(":")[0], "/m/sh ims", `the task's shell looks in the shims first: ${path}`);
        assert.equal(path.split(":").filter((d) => d === "/m/sh ims").length, 1, path);
      }
      for (const copy of ["~/.netrc~", "~/#.netrc#", "~/.#.netrc#", "~/.git-credentials.bak", "~/.config/git/credentials", "~/.cargo/credentials.toml"]) assert.ok(CODE_SECRET_PATHS.includes(copy), `code task sandbox hides ${copy}: a backup copy or another store must not read past the deny`);
      // Regression caught: a probe inside the sandbox could read browser and chat app profiles, CLI logins and shell histories, which a list of known stores had missed.
      const under = (path: string, dirs: readonly string[]): boolean => dirs.some((d) => path === d || path.startsWith(`${d}/`));
      for (const store of ["~/Library/Application Support/Firefox/Profiles", "~/Library/Application Support/Slack/Cookies", "~/Library/Preferences/.wrangler/config/default.toml", "~/.config/rclone/rclone.conf", "~/.config/a-cli-installed-later/token", "~/.local/share/amp/secrets.json", "~/.gemini/oauth_creds.json", "~/.claude.json", "~/.secrets.env", "~/.zsh_history"]) {
        assert.ok(under(store, CODE_SECRET_PATHS) && !under(store, CODE_TOOLCHAIN_PATHS), `code task sandbox hides ${store}`);
      }
      for (const open of ["~/.config/git/config", "~/.config/mise/config.toml", "~/.local/share/mise/shims/node", "~/.local/share/uv/python"]) assert.ok(under(open, CODE_TOOLCHAIN_PATHS), `builds still read ${open}`);
      // Regression caught: the folders above a worktree could not be listed, so bun ran with no environment and tests failed for want of PATH. Each entry must be a glob: a plain path would open rhobot's data whole.
      assert.deepEqual(listableParents("/h/App Support/rhobot/code/work/ct_1", ["/h/.config/rhobot", "/h/App Support/rhobot"]), ["/h/App Support/rhobot/code/wor[k]", "/h/App Support/rhobot/cod[e]", "/h/App Support/rhobo[t]"], "a code task lists the folders above it, and only those");
  passed = true;
} finally {
  await finish(passed);
}
