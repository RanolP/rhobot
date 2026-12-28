// Where the commands rhobot starts are installed, and what they run with. Only finding one on PATH: on-path.ts.
import { existsSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";

/** The environment a user-installed CLI (ego-browser) runs with: this process's own plus ~/.local/bin, where such installers put commands. */
export function userCliEnv(): NodeJS.ProcessEnv {
  return { ...process.env, PATH: `${join(homedir(), ".local", "bin")}:${process.env["PATH"] ?? ""}` };
}

/** This process's PATH, then the package managers' bin dirs a background service's PATH may lack (git finds gpg there). */
export function packageBinPath(): string {
  return [process.env["PATH"] ?? "/usr/bin:/bin", join(homedir(), ".nix-profile", "bin"), `/etc/profiles/per-user/${userInfo().username}/bin`, "/run/current-system/sw/bin", "/opt/homebrew/bin", "/usr/local/bin"].join(":");
}

/** mise, the user's tool manager: a CLI rhobot needs (uv, python, …) comes from mise before any other install. */
export function miseBin(): string | undefined {
  return miseCandidates().find((p) => existsSync(p));
}

/** Where mise may be: its own installers' places, then every directory of packageBinPath (nix-darwin's per-user profile among them). */
export function miseCandidates(): string[] {
  const home = homedir();
  const candidates = [
    process.env["MISE_EXE"],
    join(home, ".local", "bin", "mise"),
    join(home, ".local", "share", "mise", "bin", "mise"),
    join(home, ".cargo", "bin", "mise"),
    "/opt/local/bin/mise",
    ...packageBinPath().split(":").filter(Boolean).map((d) => join(d, "mise")),
  ];
  return candidates.filter((p) => p !== undefined);
}

/** mise's shims directory: each shim runs the version the current directory's mise.toml pins. */
export function miseShimsDir(): string {
  return join(process.env["MISE_DATA_DIR"] ?? join(homedir(), ".local", "share", "mise"), "shims");
}

/** A mise shim for `tool` (~/.local/share/mise/shims/<tool>), present when mise installed it even if the mise binary itself is off the known paths. */
export function miseShim(tool: string): string | undefined {
  const p = join(miseShimsDir(), tool);
  return existsSync(p) ? p : undefined;
}

/** A CLI installed outside mise (its own installer): mise's shim, ~/.local/bin, ~/.<tool>/bin, Homebrew, then PATH. */
export function cliBin(tool: string): string | undefined {
  const home = homedir();
  const pathDirs = (process.env["PATH"] ?? "").split(":").filter(Boolean).map((d) => join(d, tool));
  const candidates = [miseShim(tool), join(home, ".local", "bin", tool), join(home, `.${tool}`, "bin", tool), `/opt/homebrew/bin/${tool}`, `/usr/local/bin/${tool}`, ...pathDirs];
  return candidates.find((p) => p !== undefined && existsSync(p));
}

/** argv prefix that runs `tool` through mise (`mise exec tool@version -- tool`; mise installs it on first use), or undefined without mise. */
export function miseExec(tool: string, version = "latest"): { cmd: string; args: string[] } | undefined {
  const mise = miseBin();
  return mise ? { cmd: mise, args: ["exec", `${tool}@${version}`, "--", tool] } : undefined;
}
