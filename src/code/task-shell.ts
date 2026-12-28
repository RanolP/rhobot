import { lstatSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { insideDir } from "../supervisor/file-permission.ts";
import { NOTE_SHELL } from "./task-marks.ts";

// What the shell and the file tools of a code task may reach: network, files, environment. Apart from the tasks themselves
// (code-tasks.ts), as a dev server (dev-server.ts) lives by the same rules.

/** Domains sandboxed shell commands may reach: package registries and GitHub. */
export const CODE_NETWORK = ["github.com", "*.github.com", "*.githubusercontent.com", "registry.npmjs.org", "registry.yarnpkg.com", "pypi.org", "files.pythonhosted.org", "proxy.golang.org", "sum.golang.org", "crates.io", "static.crates.io", "index.crates.io", "repo.maven.apache.org", "plugins.gradle.org", "services.gradle.org"];

/** Credential stores under home a sandboxed shell must not read: the sandbox reads everywhere by default, and GitHub is reachable, so a key read there could leave through it. */
const SECRET_DIRS = ["~/.ssh", "~/.gnupg", "~/.aws", "~/.azure", "~/.kube", "~/.docker", "~/.terraform.d", "~/Library/Keychains", "~/Library/Cookies", "~/Library/Preferences/.wrangler",
  // Where apps and CLIs keep logins (browser cookies, chat apps, cloud CLIs): whole, because a list of the apps installed today misses the next one. CODE_TOOLCHAIN_PATHS opens what builds need.
  "~/Library/Application Support", "~/.config", "~/.local/share",
  // Coding agents and browser drivers: their logins and past conversations.
  "~/.claude", "~/.claude-personal", "~/.claude-work", "~/.openclaude", "~/.codex", "~/.gemini", "~/.grok", "~/.cursor", "~/.copilot", "~/.factory", "~/.kimi-code", "~/.commandcode", "~/.hermes", "~/.omp", "~/.pi", "~/.orca", "~/.t3", "~/.rho", "~/.executor", "~/.supermemory-claude", "~/.agent-browser", "~/.ego-browser", "~/.browserstack", "~/.mitmproxy", "~/.bash_sessions"];
const SECRET_FILES = ["~/.netrc", "~/.git-credentials", "~/.config/git/credentials", "~/.npmrc", "~/.yarnrc.yml", "~/.pypirc", "~/.pgpass", "~/.vault-token", "~/.cargo/credentials", "~/.cargo/credentials.toml", "~/.gem/credentials",
  "~/.secrets.env", "~/.claude.json", "~/.claude.json.backup", "~/.wakatime.cfg", "~/.gradle/gradle.properties", "~/.m2/settings.xml", "~/.android/adbkey", "~/.emulator_console_auth_token",
  // Shell startup files export tokens and histories keep typed ones; the task's shell has its own ZDOTDIR and reads neither.
  "~/.zshenv", "~/.zprofile", "~/.zshrc", "~/.zsh_history", "~/.bash_history", "~/.python_history", "~/.node_repl_history", "~/.psql_history"];
/** Read again inside the denied directories: git's and mise's settings and the toolchains mise and uv installed. A SECRET_FILES path inside one stays denied (the sandbox puts the narrower deny last). */
export const CODE_TOOLCHAIN_PATHS = ["~/.config/git", "~/.config/mise", "~/.local/share/mise", "~/.local/share/uv"];
/** allowRead entries that let a task list, not read into, the folders above its worktree inside rhobot's private dirs: bun starts with an empty environment (no PATH) when it cannot list them. A plain path would open the whole folder; one with a glob character matches that one path only, so the last letter is written as a set. */
export function listableParents(dir: string, privateDirs: readonly string[]): string[] {
  const parents: string[] = [];
  for (let d = dirname(dir); privateDirs.some((p) => insideDir(p, d)); d = dirname(d)) parents.push(`${d.slice(0, -1)}[${d.slice(-1)}]`);
  return parents;
}
/** A deny names an exact path, so an editor's backup or autosave copy of a secret file (.netrc~, #.netrc#, .#.netrc#, .netrc.bak) would read through it: list those copies too. */
function secretFileCopies(path: string): string[] {
  const slash = path.lastIndexOf("/");
  const dir = path.slice(0, slash + 1);
  const name = path.slice(slash + 1);
  return [path, `${path}~`, `${path}.bak`, `${path}.orig`, `${path}.swp`, `${dir}#${name}#`, `${dir}.#${name}#`, `${dir}.#${name}`];
}
export const CODE_SECRET_PATHS = [...SECRET_DIRS, ...SECRET_FILES.flatMap(secretFileCopies)];

/** Environment variables that look like secrets: unset for sandboxed commands. Broad on purpose (a probe found *_ACCESS_KEY slipping past an API_KEY-only match); the git config pairs rhobot sets itself are not secrets. */
export function secretEnvNames(env: Record<string, string | undefined>): string[] {
  return Object.keys(env).filter((name) => /TOKEN|SECRET|PASS|KEY|CREDENTIAL|AUTH/i.test(name) && !/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(name));
}

/** Host variables a code task keeps: terminal, locale, temp, XDG, proxy/CA, and toolchain roots builds look up. An allowlist, not a secret filter: a credential in an innocuous name (DATABASE_URL, *_DSN, webhook URLs) never matches a secret pattern. Idea from Agent Safehouse's sanitized env (github.com/eugene1g/agent-safehouse, Apache-2.0). */
const CODER_ENV_KEEP = new Set(["PATH", "HOME", "SHELL", "TMPDIR", "USER", "LOGNAME", "TERM", "COLORTERM", "TERM_PROGRAM", "TERM_PROGRAM_VERSION", "LANG", "TZ", "TMP", "TEMP", "EDITOR", "VISUAL", "__CF_USER_TEXT_ENCODING",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
  "SDKROOT", "DEVELOPER_DIR", "JAVA_HOME", "GOPATH", "GOROOT", "CARGO_HOME", "RUSTUP_HOME", "PYENV_ROOT", "NVM_DIR", "VOLTA_HOME", "PNPM_HOME", "BUN_INSTALL", "DENO_INSTALL", "ANDROID_HOME", "ANDROID_SDK_ROOT", "HOMEBREW_PREFIX"]);
const CODER_ENV_KEEP_PREFIX = /^(?:LC_|XDG_|CLAUDE_|DISABLE_)/;

/** The SDK child's environment for a code task: only allowlisted host variables, minus anything secret-looking but the model token the CLI itself needs, so the sandbox's unset is a second line, not the only one. */
export function coderEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const secret = new Set(secretEnvNames(env).filter((name) => name !== "CLAUDE_CODE_OAUTH_TOKEN"));
  return Object.fromEntries(Object.entries(env).filter(([name]) => (CODER_ENV_KEEP.has(name) || CODER_ENV_KEEP_PREFIX.test(name)) && !secret.has(name)));
}

/** PATH with mise's shims first, so a repo's pinned node, pnpm and the like are found: the user's rc files, which normally put them there, are kept out of a code task. */
export function withShims(path: string | undefined, shims: string): string {
  return [shims, ...(path ?? "").split(":").filter((d) => d !== "" && d !== shims)].join(":");
}

/** zsh startup that drops exported secret-looking variables the user's own files were kept from setting but system files (/etc/zprofile and the like) still can; run at .zshenv and again at .zshrc, the last file read. */
const ZSH_SECRET_UNSET = `() {
  setopt localoptions extendedglob
  local n
  for n in \${(k)parameters}; do
    [[ \${parameters[$n]} == *export* && $n == (#i)*(token|secret|pass|key|credential|auth)* && $n != GIT_CONFIG_(KEY|VALUE)_<-> ]] && unset $n
  done
}
`;

/** A ZDOTDIR with no user files, only the shell's note of itself (leftovers.ts), the secret unset and mise's shims put first again: the system's startup files (nix-darwin's) set PATH anew over the one the child was given. */
export function taskZdotdir(path: string, shims: string): string {
  mkdirSync(path, { recursive: true });
  const first = `typeset -U path PATH\npath=('${shims.replaceAll("'", "'\\''")}' $path)\nexport PATH\n`;
  for (const file of [".zshenv", ".zshrc"]) writeFileSync(join(path, file), (file === ".zshenv" ? NOTE_SHELL : "") + ZSH_SECRET_UNSET + first);
  return path;
}

/** Where a worktree's pnpm packages live: its own directory in the shared cache, removed with the worktree. */
export function pnpmTaskDir(cacheDir: string, dir: string): string {
  return join(cacheDir, "vstore", basename(dir));
}

/** pnpm's virtual store for a worktree, outside it: the sandbox refuses writes to .vscode and the like anywhere under the working directory, and some packages ship such files, so an install inside fails with EPERM. The node_modules link beside it keeps the default layout's lookup: a package that does not declare a dependency still finds the worktree's top-level one. */
export function pnpmVirtualStore(cacheDir: string, dir: string): string {
  const own = pnpmTaskDir(cacheDir, dir);
  mkdirSync(own, { recursive: true });
  const link = join(own, "node_modules");
  if (lstatSync(link, { throwIfNoEntry: false }) === undefined) symlinkSync(join(dir, "node_modules"), link);
  return join(own, ".pnpm");
}

/** Edit and Write only inside the worktree (outside its .git); Read, Glob and Grep inside it pass on their own (the SDK's working directory). */
export function codeToolPermission(dir: string, name: string, input: Record<string, unknown>, blockedPath?: string): { behavior: "allow"; updatedInput: Record<string, unknown> } | { behavior: "deny"; message: string } {
  const path = input["file_path"] ?? input["path"];
  const write = (name === "Edit" || name === "Write") && blockedPath === undefined && typeof path === "string" && insideDir(dir, path) && !insideDir(join(dir, ".git"), path);
  if (write) return { behavior: "allow", updatedInput: input };
  // The SDK asks here about sandboxed commands it will not auto-run (compound commands, redirects, installers); the OS sandbox still bounds them (writes, network), so they run. Only an unsandboxed retry is refused.
  if (name === "Bash" && input["dangerouslyDisableSandbox"] !== true) return { behavior: "allow", updatedInput: input };
  if (name === "Bash") return { behavior: "deny", message: "this command cannot run in the sandbox; unsandboxed commands are off. Report what you needed instead." };
  return { behavior: "deny", message: `${name} is allowed only inside ${dir}` };
}
