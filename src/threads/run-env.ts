import { accountSecret, isNexusModel, NEXUS_SECRET, nexusEnv } from "../agents/agents.ts";

/**
 * The token a run uses: the default one, or its agent's account's. A missing account token throws rather than falling back,
 * so work meant for one account never runs on another.
 */
export function tokenFor(options: { oauthToken: string; accountToken?: (account: string) => string | undefined }, account: string | undefined): string {
  if (account === undefined) return options.oauthToken;
  const token = options.accountToken?.(account);
  if (token === undefined || token === "") throw new Error(`Claude account "${account}" has no token (secret ${accountSecret(account)}): store one with secret_request`);
  return token;
}

/** A run's environment: a Nexus model's run goes through Fireworks; a missing key throws rather than running the turn elsewhere. */
export function runEnv(env: Record<string, string | undefined>, model: string | undefined, nexusKey: (() => string | undefined) | undefined): Record<string, string | undefined> {
  if (model === undefined || !isNexusModel(model)) return env;
  const key = nexusKey?.();
  if (key === undefined || key.trim() === "") throw new Error(`model "${model}" runs on Fireworks Nexus but no key is stored (secret ${NEXUS_SECRET}): store one with secret_request`);
  return nexusEnv(env, key);
}
