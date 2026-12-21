/**
 * Git escapes every non-ASCII byte of a path ("voicebank/eden\354\227\220...") in `diff --stat`, `status` and name lists
 * unless core.quotepath is off, and those lists reach the user on approvals (code_ship, self_deploy) and the panel. Every
 * git child inherits the process environment, so this adds the setting to env through git's GIT_CONFIG_COUNT environment
 * config, keeping any entries already there. src/config/paths.ts applies it to process.env; src/main.ts calls that at start.
 */
export function withUnquotedGitPaths(env: NodeJS.ProcessEnv): void {
  const count = Number(env["GIT_CONFIG_COUNT"] ?? 0) || 0;
  for (let i = 0; i < count; i++) if (env[`GIT_CONFIG_KEY_${i}`]?.toLowerCase() === "core.quotepath") return;
  env[`GIT_CONFIG_KEY_${count}`] = "core.quotepath";
  env[`GIT_CONFIG_VALUE_${count}`] = "false";
  env["GIT_CONFIG_COUNT"] = String(count + 1);
}
