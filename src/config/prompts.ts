import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The config directory of the release this process was started from. */
const SHIPPED = join(fileURLToPath(new URL("../..", import.meta.url)), "config");
let live = SHIPPED;

/** Reads prompts from another release's config directory from now on: a deploy that changes only prompts leaves this process running. */
export function usePrompts(dir: string): void {
  live = dir;
}

/**
 * Where to read a prompt file now. Every read of a shipped prompt (config/*.md) goes through this at the time of use, or a
 * prompts-only deploy never reaches it; a path outside the shipped config directory (a settings.json override) stays as it is.
 */
export function livePrompt(path: string): string {
  return path.startsWith(join(SHIPPED, "/")) ? join(live, path.slice(SHIPPED.length)) : path;
}

/** A shipped prompt by its name under config/. */
export const shippedPrompt = (name: string): string => join(live, name);
