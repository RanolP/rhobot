import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * Permission for a built-in file tool. Reads inside the worktree never reach this (the SDK allows them in its working
 * directories), except under a node_modules symlink, which the SDK resolves to outside the worktree: those reads are allowed
 * here. Edit and Write pass inside the worktree, outside its .git, and not flagged by the SDK (blockedPath, e.g. a symlink
 * resolving elsewhere; a write under node_modules forks the link into a real directory first, so it is not flagged).
 * Read and Grep may also open a tool result the SDK spilled to a file because it was too large for the context
 * (<projects>/<session>/tool-results/…): that file is this session's own output, and without it the result is lost.
 * Everything else, Glob or Read outside the worktree included, is denied.
 */
export function selfToolPermission(worktree: string, name: string, input: Record<string, unknown>, blockedPath?: string, projects = join(homedir(), ".claude", "projects"), uploads?: string): { behavior: "allow"; updatedInput: Record<string, unknown> } | { behavior: "deny"; message: string } {
  const path = input["file_path"] ?? input["path"];
  const modules = join(worktree, "node_modules");
  const spilled = (name === "Read" || name === "Grep") && typeof path === "string" && isAbsolute(path) && insideDir(projects, path) && relative(projects, resolve(path)).split(sep).includes("tool-results");
  // A file the user attached in the web chat (the message names its path): Read only, so the agent can see what it was sent.
  const attached = name === "Read" && uploads !== undefined && typeof path === "string" && isAbsolute(path) && insideDir(uploads, path);
  const read = spilled || attached || ((name === "Read" || name === "Glob" || name === "Grep") && typeof path === "string" && insideDir(modules, path));
  const write = (name === "Edit" || name === "Write") && blockedPath === undefined && typeof path === "string" && insideDir(worktree, path) && !insideDir(join(worktree, ".git"), path);
  return read || write
    ? { behavior: "allow", updatedInput: input }
    : { behavior: "deny", message: `${name} is allowed only inside ${worktree} (absolute paths, .git excluded)` };
}

/** True when path (absolute, or relative to dir) stays inside dir. */
export function insideDir(dir: string, path: string): boolean {
  const rel = relative(dir, resolve(dir, path));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}
